import {escapeHtml} from '../dom';

import * as fmt from './format';
import * as survey from './survey';

interface SurveyBootstrap {
  formats: survey.SurveyFormatInfo[];
  modifiers: survey.SurveyModifierInfo[];
  enteredFormats: string[];
  picks: Record<string, survey.SurveyPick>;
  notes: string;
  hasSaved: boolean;
  results: survey.SurveyResultsSummary;
  responses?: survey.SurveyAdminResponseItem[];
}

(() => {
  const data = fmt.readJsonScript<SurveyBootstrap>('survey-data');
  if (!data) return;

  const formats = data.formats || [];
  const modifiers = data.modifiers || [];
  const lockedSet = new Set(data.enteredFormats || []);

  const state = {
    picks: data.picks || {},
    notes: data.notes || '',
    saved: Boolean(data.hasSaved),
    dirty: false,
    editSeq: 0,
    results: data.results,
    responses: data.responses,
    sort: 'demand' as 'demand' | 'ready' | 'order',
    filter: 'all',
  };

  const setStatus = (html: string) => {
    const st = document.getElementById('sub-status');
    if (st) st.innerHTML = html;
  };

  const updateStatus = () => {
    setStatus(String(survey.renderSurveyStatusNode({dirty: state.dirty, saved: state.saved})));
  };

  const renderModsCell = (fmtId: string) => {
    const td = document.querySelector(`td.mods-col[data-fmt="${fmtId}"]`);
    if (!td) return;
    const pick = state.picks[fmtId] || {level: 'none' as const, mods: []};
    td.classList.toggle('mods-empty', pick.level === 'none');
    td.innerHTML = String(survey.renderSurveyModsCellInner(fmtId, pick, modifiers));
  };

  const renderResultsTable = () => {
    const res = state.results;
    if (!res) return;
    const countEl = document.getElementById('results-count');
    if (countEl) {
      countEl.textContent = res.respondentCount === 1
        ? '1 respondent'
        : `${res.respondentCount} respondents`;
    }
    const tbody = document.getElementById('results-tbody');
    if (!tbody) return;
    tbody.innerHTML = String(
      survey.renderSurveyResultsRows({results: res, formats, modifiers, sort: state.sort})
    );
  };

  const renderResponsesTable = () => {
    if (!state.responses) return;
    const all = state.responses;
    const filtered = state.filter === 'all'
      ? all
      : all.filter(r => Boolean(r.picks[state.filter]));
    const countEl = document.getElementById('responses-count');
    if (countEl) {
      countEl.textContent = state.filter === 'all'
        ? (all.length === 1 ? '1 response' : `${all.length} responses`)
        : `${filtered.length} of ${all.length} responses`;
    }
    const tbody = document.getElementById('responses-tbody');
    if (!tbody) return;
    tbody.innerHTML = String(
      survey.renderSurveyResponsesRows({
        responses: all,
        formats,
        modifiers,
        filter: state.filter,
      })
    );
  };

  const setTab = (tab: string) => {
    const valid = tab === 'results' || (tab === 'responses' && state.responses !== undefined)
      ? tab
      : 'form';
    const paneForm = document.getElementById('pane-form');
    const paneResults = document.getElementById('pane-results');
    const paneResponses = document.getElementById('pane-responses');
    if (paneForm) paneForm.classList.toggle('hide', valid !== 'form');
    if (paneResults) paneResults.classList.toggle('hide', valid !== 'results');
    if (paneResponses) paneResponses.classList.toggle('hide', valid !== 'responses');
    const radio = document.getElementById(`tab-${valid}`) as HTMLInputElement | null;
    if (radio) radio.checked = true;
  };

  document.querySelectorAll<HTMLInputElement>('input[name="survey-tab"]').forEach(inp => {
    inp.addEventListener('change', () => {
      setTab(inp.value);
      if (history.replaceState) {
        const nextHash = inp.value === 'form' ? '' : `#${inp.value}`;
        history.replaceState(null, '', window.location.pathname + nextHash);
      }
    });
  });

  const syncTabFromHash = () => {
    const hash = window.location.hash.replace(/^#/, '');
    if (hash === 'results' || hash === 'responses') setTab(hash);
    else setTab('form');
  };

  renderResultsTable();
  renderResponsesTable();
  syncTabFromHash();
  window.addEventListener('hashchange', syncTabFromHash);

  const formPane = document.getElementById('pane-form');
  if (formPane) {
    formPane.addEventListener('change', ev => {
      const target = ev.target as HTMLInputElement | null;
      if (target?.tagName !== 'INPUT') return;
      const fid = target.getAttribute('data-fmt');
      if (!fid) return;
      if (target.type === 'radio') {
        const level = target.value as survey.SurveyInterestLevel;
        state.picks[fid] = {
          level,
          mods: level === 'none' ? [] : (state.picks[fid]?.mods || []),
        };
        renderModsCell(fid);
        state.editSeq++;
        state.dirty = true;
        state.saved = false;
        updateStatus();
      } else if (target.type === 'checkbox') {
        const mod = target.getAttribute('data-mod') as survey.SurveyModifier | null;
        if (!mod) return;
        let cur = state.picks[fid]?.mods || [];
        if (target.checked) {
          if (!cur.includes(mod)) cur.push(mod);
        } else {
          cur = cur.filter(x => x !== mod);
        }
        state.picks[fid].mods = cur;
        state.editSeq++;
        state.dirty = true;
        state.saved = false;
        updateStatus();
      }
    });
  }

  const notesInput = document.getElementById('notes-input') as HTMLTextAreaElement | null;
  if (notesInput) {
    notesInput.addEventListener('input', () => {
      state.notes = notesInput.value;
      state.editSeq++;
      state.dirty = true;
      state.saved = false;
      updateStatus();
    });
  }

  const resetBtn = document.getElementById('btn-reset');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      formats.forEach(f => {
        const locked = lockedSet.has(f.id);
        state.picks[f.id] = {level: locked ? 'entered' : 'none', mods: []};
        if (!locked) {
          const noneRadio = document.getElementById(`lvl-${f.id}-none`) as HTMLInputElement | null;
          if (noneRadio) noneRadio.checked = true;
        }
        renderModsCell(f.id);
      });
      state.notes = '';
      if (notesInput) notesInput.value = '';
      state.editSeq++;
      state.dirty = true;
      state.saved = false;
      updateStatus();
    });
  }

  const saveBtn = document.getElementById('btn-save') as HTMLButtonElement | null;
  if (saveBtn) {
    saveBtn.addEventListener('click', () => {
      const reqSeq = state.editSeq;
      saveBtn.disabled = true;
      setStatus('<span class="muted">Saving&hellip;</span>');
      void fetch('/api/survey', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify({picks: state.picks, notes: state.notes}),
      })
        .then(r => r.json().then(j => ({ok: r.ok, body: j as Record<string, unknown>})))
        .then(res => {
          if (!res.ok) {
            const errMsg = typeof res.body.error === 'string' ? res.body.error : 'Save failed.';
            setStatus(`<span class="no">${escapeHtml(errMsg)}</span>`);
            return;
          }
          state.results = res.body.results as survey.SurveyResultsSummary;
          if (Array.isArray(res.body.responses)) {
            state.responses = res.body.responses as survey.SurveyAdminResponseItem[];
          }
          if (state.editSeq === reqSeq) {
            state.dirty = false;
            state.saved = true;
          }
          updateStatus();
          renderResultsTable();
          renderResponsesTable();
        })
        .catch(() => {
          setStatus('<span class="no">Network error while saving. Please try again.</span>');
        })
        .finally(() => {
          saveBtn.disabled = false;
        });
    });
  }

  const sortSel = document.getElementById('results-sort-select') as HTMLSelectElement | null;
  if (sortSel) {
    sortSel.addEventListener('change', () => {
      state.sort = sortSel.value as 'demand' | 'ready' | 'order';
      renderResultsTable();
    });
  }

  const filterSel = document.getElementById('admin-filter-select') as HTMLSelectElement | null;
  if (filterSel) {
    filterSel.addEventListener('change', () => {
      state.filter = filterSel.value;
      renderResponsesTable();
    });
  }
})();
