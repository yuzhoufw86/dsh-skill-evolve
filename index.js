/**
 * dsh-skill-evolve — host plugin entry for DeepSeek Harness.
 *
 * Honest self-evolution:
 *   - Signals are collected from real tools/turn events.
 *   - Manual tools (scan / learn / curate) default to plan/dry-run.
 *   - The model only returns JSON proposals; this host validates, backs up,
 *     writes, audits and can restore every managed skill.
 *   - Skills are ordinary DSH skill folders (`<name>/SKILL.md`), so the normal
 *     DSH skill catalog discovers them; they are not a private side store.
 */
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';
import { SkillStore } from './store.js';
import { SignalCollector } from './signals.js';
import { AutoEvolver } from './autoEvolver.js';
import { AutoCurator } from './autoCurator.js';
import { buildTools } from './tools.js';
import { RegressionMonitor } from './watch.js';
import { createReviewService, handleReviewRequest } from './review.js';

const REVIEW_ROUTE = '/skill-evolve/review';

export const name = 'dsh-skill-evolve';
const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
/** Host services needed before this plugin mounts. The timer service is not
 * required: AutoCurator probes it defensively and falls back to an unref'd
 * interval when ctx.timer is not injected. */
export const inject = ['tools'];

function defaultDshHome() {
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '')
    return resolve(process.env.DSH_HOME.trim());
  return join(homedir(), '.dsh');
}

/**
 * Resolve plugin defaults without mutating the supplied config object.
 * The Command Code provider is already configured in this profile, so the
 * default model reuses its deepseek/deepseek-v4.1-flash route. An explicitly
 * configured provider/model always wins.
 */
export function resolveConfig(raw = {}) {
  const home = defaultDshHome();
  const input = raw && typeof raw === 'object' ? raw : {};
  const skillsRoot = typeof input.skillsRoot === 'string' && input.skillsRoot.trim() !== ''
    ? resolve(input.skillsRoot.trim())
    : join(home, 'skills');
  const logsRoot = typeof input.logsRoot === 'string' && input.logsRoot.trim() !== ''
    ? resolve(input.logsRoot.trim())
    : join(home, 'storages', 'dsh-skill-evolve');
  return {
    ...input,
    enabled: input.enabled !== false,
    skillsRoot,
    logsRoot,
    provider: typeof input.provider === 'string' && input.provider.trim() !== ''
      ? input.provider.trim()
      : 'commandcode',
    model: typeof input.model === 'string' && input.model.trim() !== ''
      ? input.model.trim()
      : 'deepseek/deepseek-v4.1-flash',
    autoEvolve: input.autoEvolve !== false,
    autoApply: input.autoApply === true,
    nudgeInterval: Number(input.nudgeInterval) > 0 ? Number(input.nudgeInterval) : 15,
    minSignals: Number(input.minSignals) > 0 ? Number(input.minSignals) : 2,
    autoEvolveWindowHours: Number(input.autoEvolveWindowHours) > 0 ? Number(input.autoEvolveWindowHours) : 24,
    maxTokens: Number(input.maxTokens) > 0 ? Number(input.maxTokens) : 4096,
    reviewTimeoutMs: Number(input.reviewTimeoutMs) > 0 ? Number(input.reviewTimeoutMs) : 120000,
    reviewRetries: Number(input.reviewRetries) >= 0 ? Number(input.reviewRetries) : 1,
    minReviewGapMinutes: Number(input.minReviewGapMinutes) > 0 ? Number(input.minReviewGapMinutes) : 10,
    maxReviewsPerDay: Number(input.maxReviewsPerDay) > 0 ? Number(input.maxReviewsPerDay) : 12,
    // Daily model budget shared by automatic reviews and manual proposal tools.
    // 0 disables that cap; defaults keep unattended spending bounded.
    dailyModelCallLimit: input.dailyModelCallLimit !== undefined && input.dailyModelCallLimit !== null
      && Number.isFinite(Number(input.dailyModelCallLimit)) && Number(input.dailyModelCallLimit) >= 0
      ? Math.floor(Number(input.dailyModelCallLimit)) : 40,
    dailyTokenBudget: input.dailyTokenBudget !== undefined && input.dailyTokenBudget !== null
      && Number.isFinite(Number(input.dailyTokenBudget)) && Number(input.dailyTokenBudget) >= 0
      ? Math.floor(Number(input.dailyTokenBudget)) : 600000,
    memoryScope: input.memoryScope === 'workspace' ? 'workspace' : 'global',
    maxDescriptionChars: Number(input.maxDescriptionChars) > 0 ? Number(input.maxDescriptionChars) : 60,
    staleAfterDays: Number(input.staleAfterDays) > 0 ? Number(input.staleAfterDays) : 14,
    archiveAfterDays: Number(input.archiveAfterDays) > 0 ? Number(input.archiveAfterDays) : 30,
    consolidate: input.consolidate === true,
    protectedSkills: typeof input.protectedSkills === 'string' ? input.protectedSkills : '',
    autoCurate: input.autoCurate !== false,
    autoCurateApply: input.autoCurateApply === true,
    autoCurateForce: input.autoCurateForce === true,
    curatorTickMinutes: Number(input.curatorTickMinutes) > 0 ? Number(input.curatorTickMinutes) : 15,
    curatorIdleMinutes: Number(input.curatorIdleMinutes) > 0 ? Number(input.curatorIdleMinutes) : 10,
    curatorIntervalMinutes: Number(input.curatorIntervalMinutes) > 0 ? Number(input.curatorIntervalMinutes) : 1440,
    failureStreakThreshold: Number(input.failureStreakThreshold) > 0 ? Number(input.failureStreakThreshold) : 3,
    // Regexes (comma-separated or array) of agent ids whose signals are not
    // recorded. Default drops only the unattributable literal `unknown`;
    // operators may e.g. add `^session-` to also mute review-only sessions
    // (note: real task sessions share that prefix too).
    signalIgnoreAgents: input.signalIgnoreAgents === undefined
      ? '^unknown$'
      : (Array.isArray(input.signalIgnoreAgents)
        ? input.signalIgnoreAgents.map((s) => String(s).trim()).filter(Boolean).join(',')
        : String(input.signalIgnoreAgents)),
    regressionWatch: input.regressionWatch !== false,
    watchWindowMinutes: Number(input.watchWindowMinutes) > 0 ? Number(input.watchWindowMinutes) : 30,
    watchMinFailures: Number(input.watchMinFailures) > 0 ? Number(input.watchMinFailures) : 3,
    watchMinTotal: Number(input.watchMinTotal) > 0 ? Number(input.watchMinTotal) : 5,
    watchMinRate: Number(input.watchMinRate) > 0 ? Number(input.watchMinRate) : 0.25,
    watchBaselineMargin: Number(input.watchBaselineMargin) > 0 ? Number(input.watchBaselineMargin) : 0.15,
  };
}

/**
 * Mount the plugin into a Cordis/DSH root context.
 * All registrations (tools, listeners) belong to this plugin fiber, so edits
 * reload them without leaking stale hooks or timers into the running host.
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig);
  if (config.enabled !== true) return;
  const logger = ctx.logger ?? console;
  const store = new SkillStore({ skillsRoot: config.skillsRoot, logsRoot: config.logsRoot });
  const monitor = new RegressionMonitor({ store, config, logger });
  const signals = new SignalCollector({ store, config, logger, monitor });
  const runtime = { ctx, store, config, signals, monitor, logger };
  const reviewer = createReviewService(runtime);
  runtime.reviewer = reviewer;

  // Register our public tools in the root tool registry. Registration
  // returns a disposer managed by the plugin's fiber (ctx.tools.register uses
  // a layer effect); do not double-wrap it.
  const tools = buildTools(runtime);
  for (const tool of tools) {
    ctx.tools.register(tool);
  }

  // A small same-origin, session-authenticated route backs the optional
  // in-GUI review panel. Wait for the host to publish webServer: plugins can
  // mount before that service exists, in which case an immediate ctx.get()
  // would read undefined and leave the route permanently unregistered.
  mountReviewRoute(ctx, reviewer, logger);

  if (signals.enabled) {
    const disposeSignals = signals.attach(ctx);
    if (typeof disposeSignals === 'function')
      ctx.effect(() => disposeSignals, 'dsh-skill-evolve: signal listeners');
  }

  const autoEvolver = new AutoEvolver({ ctx, store, config, signals, logger });
  // The evolver's listeners are registered on ctx as well; they are disposed
  // together with the plugin fiber on unload/reload.
  autoEvolver.attach();

  // Idle-time unattended curator: plan-only by default (writes a report and
  // telemetry, never touches the library until autoCurateApply is on).
  const autoCurator = new AutoCurator({
    ctx,
    store,
    config,
    logger,
    isBusy: () => autoEvolver.busy.size > 0,
  });
  if (config.enabled !== false)
    autoCurator.attach();

  // Tools (notably skill_evolve_review) reach the live evolver through the
  // shared runtime object; it is populated after mount so the reference is
  // always the mounted instance.
  runtime.autoEvolver = autoEvolver;
  runtime.autoCurator = autoCurator;

  store.audit({
    op: 'plugin.mount',
    skill: '',
    reason: `v${pkg.version}; ${config.provider}/${config.model}; autoEvolve=${config.autoEvolve}; autoApply=${config.autoApply}; autoCurate=${config.autoCurate}; autoCurateApply=${config.autoCurateApply}; consolidate=${config.consolidate}; failureStreakThreshold=${config.failureStreakThreshold}; regressionWatch=${config.regressionWatch}; dailyModelCallLimit=${config.dailyModelCallLimit}; dailyTokenBudget=${config.dailyTokenBudget}`,
  });
  logger?.info?.(
    `[skill-evolve] mounted v${pkg.version}: skills=${config.skillsRoot}, provider=${config.provider}, model=${config.model}, `
    + `autoEvolve=${config.autoEvolve}, autoApply=${config.autoApply}, autoCurate=${config.autoCurate}, autoCurateApply=${config.autoCurateApply}, consolidate=${config.consolidate}, regressionWatch=${config.regressionWatch}, `
    + `dailyModelCallLimit=${config.dailyModelCallLimit}, dailyTokenBudget=${config.dailyTokenBudget}`,
  );

  // Cordis treats the plugin return value as an effect result. Returning a
  // plain runtime object is rejected as "Invalid effect" by DSH 0.4.1-alpha.2
  // and unloads the plugin; lifecycle cleanup is owned by ctx.effect above.
  return undefined;
}

/**
 * Register the review route when the optional webServer service is available.
 * The scoped effect owns the route's disposer, so a hot remount cannot leave a
 * duplicate exact route behind. Hosts without a web server (and simple test
 * contexts) still mount the agent tools.
 */
export function mountReviewRoute(ctx, reviewer, logger) {
  const register = (webCtx) => {
    const bind = () => {
      const server = webCtx.webServer
        ?? (typeof webCtx.get === 'function' ? webCtx.get('webServer') : undefined);
      if (!server || typeof server.register !== 'function') return undefined;
      return server.register({
        kind: 'exact',
        path: REVIEW_ROUTE,
        auth: 'required',
        handler: (req, res) => handleReviewRequest(reviewer, req, res, { logger }),
      });
    };
    if (typeof webCtx.effect === 'function')
      webCtx.effect(bind, 'dsh-skill-evolve: review route');
    else
      bind();
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], register);
    return true;
  }

  const server = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer;
  if (server && typeof server.register === 'function') {
    register({
      webServer: server,
      effect: typeof ctx.effect === 'function' ? ctx.effect.bind(ctx) : undefined,
    });
    return true;
  }
  return false;
}

export default { name, inject, apply, resolveConfig };
