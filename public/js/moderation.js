import { localTime } from "./time.js";

export function moderationUI({ node, link, text, api, language, verification, rules }) {
  const translate = key => text('mod_' + key) || key;
  const json = (method, data, headers = {}) => ({
    method, headers: { 'Content-Type': 'application/json', ...headers },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const sections = ['overview','threads','replies','reports','cases','log','settings'];
  const categories = ['promotion','spam','harassment','privacy','danger','other'];
  const effective = rules?.effectiveDate && Date.parse(rules.effectiveDate+'T00:00:00Z') <= Date.now();
  const availableRules = effective ? rules.chapters.flatMap(chapter => chapter.clauses.filter(clause => !clause.pending)) : [];
  const risks = ['privacy','threat','child_safety','malware','legal_safety'];
  function input(name, options) {
    if (Array.isArray(options)) {
      const select = node('select', null, { name });
      for (const option of options) select.append(node('option', translate(option), { value: option }));
      return select;
    }
    if (options === 'textarea' || options === 'optional') return node('textarea', null, { name, ...(options === 'textarea' ? { required: '' } : {}) });
    return node('input', null, { name, type: options ?? 'text', required: '', ...(options === 'password' ? { autocomplete: 'current-password' } : {}) });
  }

  function form(fields, submit, send) {
    const container = node('form', null, { class: 'moderation-form' });
    const status = node('p', '', { role: 'status' });
    const button = node('button', translate(submit), { type: 'submit' });
    for (const [name, type, value] of fields) {
      const control = input(name, type);
      if (value !== undefined) control.value = value;
      if (type === 'hidden') { container.append(control); continue; }
      const label = node('label', translate(name));
      label.append(control);
      container.append(label);
    }
    container.append(button, status);
    container.addEventListener('submit', async event => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      try {
        await send(Object.fromEntries(new FormData(container)), container);
        status.textContent = translate('saved');
      } catch (error) {
        status.textContent = text('mod_' + error.message) || translate('failed');
      } finally { button.disabled = false; }
    });
    return container;
  }

  const targetLabel = (kind, id) => kind && id ? (kind === 'thread' ? 't' : 'r') + id : '—';
  function table(rows) {
    if (!rows.length) return node('p',translate('empty'));
    const headers = Object.keys(rows[0]);
    const wrapper = node('div',null,{class:'table-scroll'});
    const table = node('table',null,{class:'management-table'});
    const head = node('tr');
    for (const key of headers) head.append(node('th',translate(key),{scope:'col'}));
    const thead = node('thead');
    thead.append(head);
    const body = node('tbody');
    for (const row of rows) {
      const tr = node('tr');
      for (const key of headers) {
        const value = row[key];
        const td = node('td',null,{class: key.endsWith('_at') || key === 'actions' ? 'management-nowrap' : 'management-value'});
        if (value instanceof Node) td.append(value);
        else if (key.endsWith('_at') && value) td.textContent = localTime(value);
        else td.textContent = value == null || value === '' ? '—' : typeof value === 'string' && text('mod_' + value) ? translate(value) : String(value);
        tr.append(td);
      }
      body.append(tr);
    }
    table.append(thead,body);
    wrapper.append(table);
    return wrapper;
  }

  function reportLink(kind,id) {
    return link(translate('report'), `/report?kind=${kind}&id=${id}`);
  }

  function reportPage() {
    const params = new URLSearchParams(location.search);
    const kind = params.get('kind'), id = params.get('id');
    if (!['thread','reply'].includes(kind) || !/^[1-9][0-9]*$/.test(id ?? '')) return [node('p',translate('invalid_target'))];
    const request_id = crypto.randomUUID();
    return [node('h1',`${translate('report')} #${targetLabel(kind,id)}`),
      node('p',translate('report_help')),
      form([['category',categories],['note','optional']], 'report', async (values, element) => {
        await api('/api/reports',json('POST',{...values,kind,id,request_id,verification:await verification(element,'report')}));
        element.replaceChildren(node('p',translate('saved'),{role:'status'}));
      })];
  }

  function notices(cases, standalone = false, serverNow = Date.now()) {
    const section = node('section',null,{class:'thread-replies'});
    const clockOffset = serverNow - Date.now();
    for (const review of cases) {
      const item = node('article',null,{class:'thread-row'});
      item.append(node('h2',`${translate(review.status)} · #${targetLabel(review.target_kind,review.target_id)}`),
        (()=>{const p=node('p',translate('rule')+' ');p.append(ruleLinks(review.rule,review.rule_version),' / '+review.rule_version+' · '+translate(review.action));return p;})());
      if (review.summary) item.append(node('p',review.summary,{class:'plain-text'}));
      if (review.evidence_summary) item.append(node('p',translate('evidence') + ' · ' + review.evidence_summary,{class:'plain-text'}));
      if (review.current_summary) item.append(node('p',review.current_summary,{class:'plain-text'}));
      const format = localTime;
      item.append(node('p',`${translate('started_at')} ${format(review.started_at)} · ${translate('deadline_at')} ${format(review.deadline_at)}`));
      item.append(node('p',translate('response_kind') + ' · ' + translate(review.response_kind ?? 'no_response')));
      if (review.status === 'under_review') {
        const remaining = Math.max(0,Math.ceil((Date.parse(review.deadline_at)-Date.now()-clockOffset)/60000));
        item.append(node('p',translate('minutes_left') + ' · ' + remaining));
      }
      if (!standalone) item.append(link(translate('case_link'),`/moderation?case=${review.id}`));
      if (standalone && ['under_review','hidden'].includes(review.status) && !review.response_kind) {
        const prefix = review.target_kind === 'thread' ? 'orfrums-owner-' : 'orfrums-reply-owner-';
        const token = localStorage.getItem(prefix + review.target_id);
        item.append(token
          ? form([['response',['appeal','admit']],['content','optional']], 'send_response', async values => {
            await api(`/api/moderation/${review.id}/response`,json('POST',values,{'X-Post-Ownership':token}));
            location.reload();
          })
          : node('p',translate('owner_required')));
      }
      section.append(item);
    }
    return section;
  }

  const classification = event => /^test(?:[-_.]|$)/i.test(event.rule ?? '') ? 'test_record' : 'official_record';

  function logDetail(event, back) {
    return [node('h2',translate('event_detail')+' #'+event.id),link(translate('back_log'),back),
      table(Object.entries({...event,classification:classification(event)}).map(([key,value]) => ({
        field:translate(key),
        value: key === 'rule' && value ? ruleLinks(value,event.rule_version) : key === 'case_id' && value ? link('#'+value,`/moderation?case=${value}`) : key.endsWith('_at') && value ? localTime(value) : value,
      })))];
  }

  function logTable(rows, base) {
    return table(rows.map(row => ({
      id:row.id, case_id:row.case_id, target_id:targetLabel(row.target_kind,row.target_id),
      rule:row.rule ? ruleLinks(row.rule,row.rule_version) : '—',rule_version:row.rule_version,
      action:row.action,status:row.status,classification:classification(row),created_at:row.created_at,
      actions:link(translate('event_detail'),base+row.id),
    })));
  }

  function publicPage(data, options) {
    const result = [node('h1',translate('public_log'))];
    if (data.event) return [...result,...logDetail(data.event,'/moderation')];
    if (options.has('case')) result.push(data.rows.length ? notices(data.rows,true,data.server_now) : node('p',translate('empty')));
    else result.push(logTable(data.rows,'/moderation?event='));
    if (data.next) result.push(link(translate('older'),`/moderation?before=${data.next}`));
    return result;
  }

  function adminPage(data, section) {
    const heading = node('h1',translate('admin'));
    if (!data) return [heading, form([['password','password']], 'login', async (values, element) => {
      await api('/api/admin/session',json('POST',{...values,verification:await verification(element,'admin_login')}));
      location.assign('/admin');
    })];
    const nav = node('nav',null,{class:'moderation-nav'});
    for (const name of sections) nav.append(link(translate(name),`/admin?section=${name}`));
    const logout = form([], 'logout', async () => {
      await api('/api/admin/session',json('DELETE'));
      location.assign('/admin');
    });
    const out = [heading,nav,logout,node('h2',translate(section))];
    const panel = node('section');
    out.push(panel);
    const update = (endpoint, values) => api('/api/admin/'+endpoint,json('POST',values)).then(() => location.reload());
    if (section === 'log' && data.event) return [...out,...logDetail(data.event,'/admin?section=log')];
    function openPanel(title, content) {
      panel.replaceChildren(node('h3',title),content);
      panel.scrollIntoView();
      panel.querySelector('input:not([type=hidden]),textarea,select,button')?.focus();
    }
    function action(label, handle) {
      const anchor = link(translate(label),'#management-action');
      anchor.addEventListener('click',event=>{event.preventDefault();handle();});
      return anchor;
    }
    panel.id = 'management-action';
    function reviewForm(fields, send) {
    const element = form(fields,'save',async (values, container) => {
      const chosen = [...container.querySelectorAll('input[name=rules]:checked')].map(input => input.value);
      if (!chosen.length) throw new Error('rules_not_effective');
      await send({...values,rules:chosen},container);
    });
    const choices = node('fieldset');
    choices.append(node('legend',translate('select_rules')));
    if (!availableRules.length) choices.append(node('p',translate('rules_not_effective')));
    for (const clause of availableRules) {
      const label = node('label');
      const checkbox = node('input',null,{type:'checkbox',name:'rules',value:clause.id});
      const description = node('p',null,{class:'plain-text'});
      description.hidden = true;
      description.textContent = clause.body;
      checkbox.addEventListener('change',()=>{description.hidden=!checkbox.checked;});
      label.append(checkbox,' '+clause.id+' — '+clause.heading,description);
      choices.append(label);
    }
    element.prepend(choices);
    if (!availableRules.length) element.querySelector('button[type=submit]').disabled = true;
    return element;
  }
  function ruleLinks(value, version) {
    const result = node('span');
    const ids = String(value ?? '').split(',');
    ids.forEach((id,index)=>{
      if (index) result.append(', ');
      const known = version === rules?.version && rules.chapters.some(chapter=>chapter.clauses.some(clause=>clause.id===id));
      result.append(known ? link(id,'/rules?version='+encodeURIComponent(version)+'#rule-'+id.replace('.','-')) : document.createTextNode(id));
    });
    return result;
  }

  function startFrom(kind,id,selectedAction,reportId) {
      const urgent = selectedAction === 'hide';
      const fields = [['kind','hidden',kind],['id','hidden',id],['action','hidden',selectedAction]];
      if (urgent) fields.push(['rule'],['version']);
      fields.push(['reason','textarea'],['evidence','textarea']);
      if (urgent) fields.push(['risk',risks]);
      else fields.push(['summary','textarea'],['public_evidence','textarea']);
      if (reportId) fields.push(['report_id','hidden',reportId]);
      const save = async (values,element)=>{
        await api('/api/admin/cases',json('POST',values));
        element.replaceChildren(node('p',translate('saved'),{role:'status'}),link(translate('back_list'),location.pathname+location.search));
      };
      openPanel(translate(selectedAction)+' #'+targetLabel(kind,id),urgent ? form(fields,'save',save) : reviewForm(fields,save));
    }
    function handleReport(row) {
      openPanel(translate('handle'),form([['action',['dismiss','resolve','start']]],'handle',async ({action},element)=>{
        if (action === 'start') { startFrom(row.target_kind,row.target_id,'start',row.id); return; }
        await api('/api/admin/reports',json('POST',{id:row.id,action}));
        element.replaceChildren(node('p',translate('saved'),{role:'status'}),link(translate('back_list'),'/admin?section=reports'));
      }));
    }
    function deleteFrom(row) {
      openPanel(translate('delete'),form([['reason','textarea'],['summary','optional']],'delete',async(values,element)=>{
        if (!confirm(translate('confirm_delete'))) throw new Error('canceled');
        await api('/api/admin/cases',json('POST',{...values,id:row.active_case,action:'delete'}));
        element.replaceChildren(node('p',translate('saved'),{role:'status'}),link(translate('back_list'),location.pathname+location.search));
      }));
    }
    if (section === 'overview') out.push(table([data.totals]),table(data.boards.map(row=>({...row,slug:link('/'+row.slug+'/', '/boards/'+row.slug)}))),node('p',translate('posting_mode')+' · '+translate(data.settings.posting_mode)));
    else if (section === 'settings') {
      for (const [key,value] of Object.entries(data)) {
        const options = key === 'posting_mode' ? ['closed','testing','public'] : 'number';
        out.push(form([[key,options,value]], 'save', values => update('settings',{key,value:values[key]})));
      }
    } else {
      if (section === 'cases') {
        out.push(node('p',translate('public_summary_help')));
        out.push(reviewForm([['kind',['thread','reply']],['id','number'],
          ['reason','textarea'],['evidence','textarea'],['summary','textarea'],['public_evidence','textarea']],
          values => update('cases',{...values,action:'start'})));
        out.push(form([['action',['hide','purge']],['kind',['thread','reply']],['id','number'],
          ['rule'],['version'],['reason','textarea'],['evidence','textarea'],['risk',risks]],'save',values => {
          if (values.action === 'purge' && !confirm(translate('confirm_delete'))) throw new Error('canceled');
          return update('cases',values);
        }));
        out.push(form([['id','number'],['action',['withdraw','re_review','delete']],['reason','textarea'],['summary','optional']],
          'save',values => {
            if (values.action === 'delete' && !confirm(translate('confirm_delete'))) throw new Error('canceled');
            return update('cases',{...values,summary:values.summary || undefined});
          }));
      }
      if (section === 'log') {
        out.push(logTable(data.rows,'/admin?section=log&event='));
        if (data.next) out.push(link(translate('older'),`/admin?section=log&before=${data.next}`));
        return out;
      }
      const rows = data.rows.map(row => {
        if (!['threads','replies','reports','cases'].includes(section)) return row;
        const kind = section === 'threads' ? 'thread' : section === 'replies' ? 'reply' : row.target_kind;
        const id = row.target_id ?? row.id;
        const actions = node('div',null,{class:'management-actions'});
        actions.append(action('original',async()=>{
          try {
            const target = await api(`/api/admin/target?kind=${kind}&id=${id}`);
            const preview = node('div');
            preview.append(link(translate('original'),`/threads/${target.thread_id}${kind==='reply'?'?reply='+id+'#r'+id:''}`),
              node('p',target.content,{class:'plain-text'}));
            openPanel(translate('original'),preview);
          } catch { openPanel(translate('original'),node('p',translate('invalid_target'),{role:'status'})); }
        }));
        if (section === 'reports' && row.status === 'pending') actions.append(action('handle',()=>handleReport(row)));
        if (section === 'threads' || section === 'replies') {
          if (row.status === 'normal') actions.append(action('start',()=>startFrom(kind,id,'start')));
          actions.append(link(translate('cases'),`/admin?section=cases&kind=${kind}&target=${id}`));
          if (row.status !== 'hidden') actions.append(action('hide',()=>startFrom(kind,id,'hide')));
          if (row.active_case) actions.append(action('delete',()=>deleteFrom(row)));
        }
        const {active_case,...fields} = row;
        return {...fields,actions};
      });
      out.push(table(rows));
      if (data.next) out.push(link(translate('older'),location.pathname+'?'+new URLSearchParams({...Object.fromEntries(new URLSearchParams(location.search)),section,before:data.next})));
    }
    return out;
  }

  return { publicPage,adminPage,reportPage,reportLink,notices,sections };
}
