/**
 * dsh-skill-evolve optional Web client: a small review panel docked in the
 * conversation composer. It is plain JS (no build step) and talks only to
 * the plugin's own session-authenticated, same-origin review route.
 */
(function () {
  if (typeof window === 'undefined' || !window.__ModuleLoader__) return;
  window.__ModuleLoader__.load({
    id: 'dsh-skill-evolve-plugin',
    factory: function (require) {
      var React = require('react');
      var h = React.createElement;
      var useState = React.useState;
      var useEffect = React.useEffect;
      var useRef = React.useRef;
      var useCallback = React.useCallback;
      var ENDPOINT = '/skill-evolve/review';
      var TOKEN = {
        surface: 'var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-base, #ffffff))',
        bg: 'var(--dsw-alias-bg-base, #ffffff)',
        text: 'var(--dsw-alias-label-primary, #1f2328)',
        muted: 'var(--dsw-alias-label-secondary, #6b7280)',
        border: 'var(--dsw-alias-border-primary, rgba(127,127,127,0.28))',
        accent: 'var(--dsw-alias-accent-primary, #3b6ef6)',
        onAccent: 'var(--dsw-alias-label-on-accent, #ffffff)',
        danger: 'var(--dsw-alias-label-danger, #c62828)',
        success: 'var(--dsw-alias-label-success, #2e7d32)',
        code: 'var(--dsw-alias-bg-secondary, rgba(127,127,127,0.08))',
      };
      var mono = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

      function btnStyle(kind) {
        var base = {
          padding: '4px 10px', borderRadius: 6, fontSize: 12, lineHeight: '18px',
          cursor: 'pointer', border: '1px solid ' + TOKEN.border,
          background: 'transparent', color: TOKEN.text,
        };
        if (kind === 'primary') {
          base.background = TOKEN.accent;
          base.color = TOKEN.onAccent;
          base.borderColor = TOKEN.accent;
        } else if (kind === 'danger') {
          base.color = TOKEN.danger;
          base.borderColor = TOKEN.danger;
        }
        return base;
      }

      function badgeStyle(color) {
        return {
          display: 'inline-block', fontSize: 11, lineHeight: '16px', padding: '1px 6px',
          borderRadius: 999, border: '1px solid ' + (color || TOKEN.border),
          color: color || TOKEN.muted, whiteSpace: 'nowrap',
        };
      }

      function preStyle(maxHeight) {
        return {
          margin: '4px 0 0', padding: '8px 10px', borderRadius: 6, background: TOKEN.code,
          color: TOKEN.text, fontSize: 12, lineHeight: '18px', fontFamily: mono,
          whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', overflow: 'auto',
          maxHeight: maxHeight || 240,
        };
      }

      function errorText(e) {
        return String((e && e.message) || e || '未知错误');
      }

      function SkillPreview(props) {
        var skill = props.skill;
        var action = skill.action === 'patch' ? '更新' : '新建';
        var children = [];
        if (skill.description)
          children.push(h('div', { key: 'desc', style: { fontSize: 11, lineHeight: '16px', color: TOKEN.muted } }, skill.description));
        if (skill.rationale)
          children.push(h('div', { key: 'why', style: { fontSize: 11, lineHeight: '16px', marginTop: 4, whiteSpace: 'pre-wrap' } }, skill.rationale));
        if (skill.action === 'patch') {
          if (Array.isArray(skill.edits) && skill.edits.length > 0) {
            skill.edits.forEach(function (e, i) {
              children.push(h('div', { key: 'edit-' + i, style: { marginTop: 6 } },
                h('div', { style: { fontSize: 11, color: TOKEN.muted } }, '替换 #' + (i + 1) + ' · 原文'),
                h('pre', { style: preStyle(96) }, e.old_text || ''),
                h('div', { style: { fontSize: 11, color: TOKEN.muted, marginTop: 3 } }, '替换 #' + (i + 1) + ' · 新文'),
                h('pre', { style: preStyle(120) }, e.new_text || '')));
            });
          }
          if (skill.section) {
            children.push(h('div', { key: 'section', style: { marginTop: 6 } },
              h('div', { style: { fontSize: 11, color: TOKEN.muted } }, '追加段落'),
              h('pre', { style: preStyle(120) }, skill.section)));
          }
          if (!skill.original) {
            children.push(h('div', { key: 'missing', style: { fontSize: 11, color: TOKEN.muted, marginTop: 6 } },
              '未读到原技能内容（可能已被移动或删除）；请以实际校验结果为准。'));
          }
          if (skill.predicted)
            children.push(h('details', { key: 'predicted', style: { marginTop: 6 } },
              h('summary', { style: { fontSize: 11, cursor: 'pointer', color: TOKEN.muted } }, '查看修改后全文'),
              h('pre', { style: preStyle(160) }, skill.predicted)));
        } else {
          children.push(h('div', { key: 'body-label', style: { fontSize: 11, color: TOKEN.muted, marginTop: 6 } }, '新建内容'));
          children.push(h('pre', { key: 'body', style: preStyle(140) }, skill.body || ''));
        }
        if (Array.isArray(skill.supportFiles) && skill.supportFiles.length > 0) {
          children.push(h('details', { key: 'support', style: { marginTop: 6 } },
            h('summary', { style: { fontSize: 11, cursor: 'pointer', color: TOKEN.muted } },
              '支持文件（' + skill.supportFiles.length + '）'),
            skill.supportFiles.map(function (f, i) {
              return h('div', { key: 'support-' + i, style: { marginTop: 3 } },
                h('div', { style: { fontSize: 11, fontFamily: mono, color: TOKEN.muted } }, f.path),
                h('pre', { style: preStyle(100) }, f.content));
            })));
        }
        return h('div', { style: { marginTop: 6, paddingTop: 6, borderTop: '1px dashed ' + TOKEN.border } },
          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' } },
            h('span', { style: badgeStyle(action === '更新' ? TOKEN.accent : TOKEN.success) }, action),
            h('strong', { style: { fontSize: 12 } }, skill.name || '（未命名）')),
          h('details', { style: { marginTop: 4 } },
            h('summary', { style: { fontSize: 11, cursor: 'pointer', color: TOKEN.accent } },
              skill.action === 'patch' ? '查看修改预览' : '查看新建内容'),
            h('div', { style: { marginTop: 4 } }, children)));
      }

      function ReviewPanel() {
        var stateHook = useState(null);
        var review = stateHook[0], setReview = stateHook[1];
        var openHook = useState(false);
        var open = openHook[0], setOpen = openHook[1];
        var busyHook = useState('');
        var busy = busyHook[0], setBusy = busyHook[1];
        var errHook = useState('');
        var error = errHook[0], setError = errHook[1];
        var noteHook = useState('');
        var notice = noteHook[0], setNotice = noteHook[1];
        var editingHook = useState('');
        var editingId = editingHook[0], setEditingId = editingHook[1];
        var draftHook = useState('');
        var draft = draftHook[0], setDraft = draftHook[1];
        var alive = useRef(true);

        var refresh = useCallback(function () {
          return fetch(ENDPOINT, {
            method: 'GET', credentials: 'same-origin', cache: 'no-store',
            headers: { accept: 'application/json' },
          }).then(function (response) {
            return response.text().then(function (text) {
              var data = null;
              try { data = JSON.parse(text); } catch (e) { data = null; }
              if (!response.ok || !data || !data.ok)
                throw new Error((data && data.error) || ('HTTP ' + response.status));
              if (alive.current) {
                setReview(data.state);
                setError('');
              }
            });
          }, function (e) {
            throw new Error(errorText(e));
          }).catch(function (e) {
            if (alive.current) setError('读取待确认提案失败：' + errorText(e));
          });
        }, []);

        useEffect(function () {
          alive.current = true;
          void refresh();
          var timer = setInterval(function () {
            if (typeof document === 'undefined' || !document.hidden) void refresh();
          }, 30000);
          var onFocus = function () { void refresh(); };
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function')
            window.addEventListener('focus', onFocus);
          return function () {
            alive.current = false;
            clearInterval(timer);
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function')
              window.removeEventListener('focus', onFocus);
          };
        }, [refresh]);

        useEffect(function () {
          if (!open) return undefined;
          var onKey = function (event) { if (event && event.key === 'Escape') setOpen(false); };
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function')
            window.addEventListener('keydown', onKey);
          return function () {
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function')
              window.removeEventListener('keydown', onKey);
          };
        }, [open]);

        function post(body) {
          var key = String(body.action || '') + ':' + String(body.proposalId || '');
          setBusy(key);
          setError('');
          setNotice('');
          return fetch(ENDPOINT, {
            method: 'POST', credentials: 'same-origin', cache: 'no-store',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(body),
          }).then(function (response) {
            return response.text().then(function (text) {
              var data = null;
              try { data = JSON.parse(text); } catch (e) { data = null; }
              if (!response.ok || !data || !data.ok)
                throw new Error((data && data.error) || ('HTTP ' + response.status));
              if (!alive.current) return;
              if (data.state) setReview(data.state);
              setNotice(data.message || '已完成');
              if (body.action === 'edit') {
                setEditingId('');
                setDraft('');
              }
            });
          }).catch(function (e) {
            if (alive.current) setError('操作失败：' + errorText(e));
          }).then(function () {
            if (alive.current) setBusy('');
          });
        }

        function saveEdit(proposalId) {
          var parsed;
          try {
            parsed = JSON.parse(draft);
          } catch (e) {
            setError('编辑内容不是合法 JSON：' + errorText(e));
            return;
          }
          if (!Array.isArray(parsed)) {
            setError('skills 必须是数组');
            return;
          }
          void post({ action: 'edit', proposalId: proposalId, skills: parsed });
        }

        var total = review ? review.total : 0;
        var pending = review && Array.isArray(review.pending) ? review.pending : [];
        var isOpen = open;
        var panelChildren = [];
        panelChildren.push(
          h('div', { key: 'header', style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 } },
            h('strong', { style: { fontSize: 13 } }, '技能演化 · 待确认'),
            h('span', { style: badgeStyle(total > 0 ? TOKEN.accent : TOKEN.muted) }, String(total)),
            h('button', {
              type: 'button', style: btnStyle(),
              onClick: function () { void refresh(); },
              'aria-label': '刷新待确认提案',
            }, '刷新'),
            h('button', {
              type: 'button', style: Object.assign(btnStyle(), { marginLeft: 'auto' }),
              onClick: function () { setOpen(false); },
            }, '关闭')));
        panelChildren.push(
          h('div', { key: 'hint', style: { fontSize: 11, color: TOKEN.muted, marginBottom: 6, lineHeight: '16px' } },
            '提案只是草稿；批准会校验、备份并留痕，拒绝不改技能库。'));
        if (error) panelChildren.push(
          h('div', { key: 'error', role: 'alert',
            style: { fontSize: 11, lineHeight: '16px', color: TOKEN.danger, border: '1px solid ' + TOKEN.danger,
              borderRadius: 6, padding: '4px 6px', marginBottom: 6, whiteSpace: 'pre-wrap', maxHeight: 60, overflow: 'auto' } }, error));
        if (notice) panelChildren.push(
          h('div', { key: 'notice', role: 'status',
            style: { fontSize: 11, lineHeight: '16px', color: TOKEN.success, border: '1px solid ' + TOKEN.success,
              borderRadius: 6, padding: '4px 6px', marginBottom: 6, whiteSpace: 'pre-wrap',
              maxHeight: 60, overflow: 'auto' } }, notice));
        if (!review) {
          panelChildren.push(h('div', { key: 'loading', style: { fontSize: 12, color: TOKEN.muted } }, '读取中…'));
        } else if (total === 0) {
          panelChildren.push(
            h('div', { key: 'empty', style: { fontSize: 12, color: TOKEN.muted, whiteSpace: 'pre-wrap', lineHeight: '18px' } },
              '暂无待确认提案。'));
        } else {
          pending.forEach(function (p) {
            var editing = editingId === p.id;
            var meta = [];
            if (p.trigger || p.source) meta.push('来源 ' + (p.trigger || p.source));
            if (p.provenance && p.provenance.model) meta.push('模型 ' + p.provenance.model);
            if (p.provenance && p.provenance.signalCount !== null && p.provenance.signalCount !== undefined)
              meta.push('信号 ' + p.provenance.signalCount + ' 条');
            if (p.at) {
              var when = new Date(p.at);
              meta.push('生成 ' + (Number.isNaN(when.getTime()) ? p.at : when.toLocaleString()));
            }
            if (p.editedAt) meta.push('人工已编辑');
            var card = [
              h('div', { key: 'meta', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                h('strong', { style: { fontSize: 12, fontFamily: mono } }, p.id),
                h('span', { style: { fontSize: 11, color: TOKEN.muted } }, meta.join(' · '))),
            ];
            if (Array.isArray(p.warnings) && p.warnings.length > 0)
              card.push(h('div', { key: 'warn', style: { marginTop: 4 } },
                p.warnings.map(function (w, i) {
                  return h('span', { key: 'w-' + i, style: Object.assign(badgeStyle(TOKEN.danger), { marginRight: 6 }) },
                    String(w.title || w.rule || '安全提醒'));
                }),
                h('div', { style: { fontSize: 11, color: TOKEN.muted, marginTop: 2 } }, '安全提醒：请确认后再批准')));
            (p.skills || []).forEach(function (s, i) {
              card.push(h(SkillPreview, { key: 's-' + i, skill: s }));
            });
            if (editing) {
              card.push(h('div', { key: 'edit-area', style: { marginTop: 8 } },
                h('div', { style: { fontSize: 11, color: TOKEN.muted, marginBottom: 2 } },
                  '编辑 skills 数组（完整替换；保存只更新提案，不写技能文件）'),
                h('textarea', {
                  value: draft, spellCheck: false, rows: 8,
                  onChange: function (event) { setDraft(event.target.value); },
                  'aria-label': '编辑提案 skills JSON',
                  style: { width: '100%', boxSizing: 'border-box', resize: 'vertical', padding: 6, maxHeight: 160,
                    borderRadius: 6, border: '1px solid ' + TOKEN.border, background: TOKEN.bg,
                    color: TOKEN.text, fontSize: 11, lineHeight: '16px', fontFamily: mono },
                }),
                h('div', { key: 'edit-actions', style: { display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' } },
                  h('button', {
                    type: 'button', style: btnStyle('primary'), disabled: busy !== '',
                    onClick: function () { saveEdit(p.id); },
                  }, busy === 'edit:' + p.id ? '保存中…' : '保存编辑（不写盘）'),
                  h('button', {
                    type: 'button', style: btnStyle(), disabled: busy !== '',
                    onClick: function () { setEditingId(''); setDraft(''); setError(''); },
                  }, '取消编辑'))));
            }
            card.push(h('div', { key: 'actions', style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } }, [
              h('button', {
                key: 'approve', type: 'button', style: btnStyle('primary'), disabled: busy !== '' || editing,
                onClick: function () { void post({ action: 'approve', proposalId: p.id }); },
              }, busy === 'approve:' + p.id ? '写入中…' : '批准应用'),
              h('button', {
                key: 'reject', type: 'button', style: btnStyle('danger'), disabled: busy !== '' || editing,
                onClick: function () {
                  var ok = true;
                  if (typeof window !== 'undefined' && typeof window.confirm === 'function')
                    ok = window.confirm('确认拒绝提案 ' + p.id + '？技能库不会改动。');
                  if (ok) void post({ action: 'reject', proposalId: p.id });
                },
              }, '拒绝'),
              h('button', {
                key: 'edit', type: 'button', style: btnStyle(), disabled: busy !== '' || editing,
                onClick: function () {
                  setEditingId(p.id);
                  setDraft(JSON.stringify((p.skills || []).map(function (s) {
                    if (s.raw) return s.raw;
                    return {
                      action: s.action, name: s.name, description: s.description,
                      rationale: s.rationale, category: s.category, section: s.section,
                      edits: s.edits, body: s.body, baseHash: s.baseHash, supportFiles: s.supportFiles,
                    };
                  }), null, 2));
                  setError('');
                  setNotice('');
                },
              }, '编辑提案'),
            ]));
            panelChildren.push(h('div', { key: 'proposal-' + p.id,
              style: { border: '1px solid ' + TOKEN.border, borderRadius: 6, padding: '6px 8px', marginBottom: 6, background: TOKEN.bg } },
              card));
          });
          if (review.hidden > 0)
            panelChildren.push(h('div', { key: 'hidden', style: { fontSize: 12, color: TOKEN.muted, marginTop: 4 } },
              '另有 ' + review.hidden + ' 条较早提案未在面板中展示（请用 skill_evolve_apply_pending 查看）。'));
        }

        return h('div', { style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
          h('button', {
            type: 'button', 'aria-expanded': isOpen,
            style: Object.assign(btnStyle(), { display: 'inline-flex', alignItems: 'center', gap: 6 }),
            onClick: function () {
              var next = !open;
              setOpen(next);
              if (next) void refresh();
            },
          }, '技能演化', h('span', { style: badgeStyle(total > 0 ? TOKEN.accent : TOKEN.muted) }, String(total))),
          open ? h('div', {
            role: 'dialog', 'aria-label': '技能演化待确认提案',
            style: {
              position: 'absolute', bottom: 'calc(100% + 8px)', left: 0,
              width: 'min(410px, calc(100vw - 24px))', maxHeight: 'min(320px, 56vh)', overflow: 'auto',
              padding: 10, borderRadius: 8, border: '1px solid ' + TOKEN.border,
              background: TOKEN.surface, color: TOKEN.text, zIndex: 1000,
              boxShadow: '0 8px 22px rgba(0,0,0,0.2)', boxSizing: 'border-box',
            },
          }, panelChildren) : null);
      }

      var exports = { inject: ['slots'] };
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
      exports.apply = function (ctx) {
        return ctx.slots.inject('conversation.composer.dock', function () {
          return ctx.slots.register({
            name: 'conversation.composer.dock',
            id: 'skill-evolve-review',
            order: 20,
          }, ReviewPanel);
        });
      };
      return exports;
    },
  });
})();
