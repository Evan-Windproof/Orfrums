export function moderationUI({ node, link, text, api, language }) {
  const translate = key => text('mod_' + key) || key;
  const json = (method, data, headers = {}) => ({
    method, headers: { 'Content-Type': 'application/json', ...headers },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const sections = ['overview','threads','replies','reports','cases','log','settings'];
  const categories = ['promotion','spam','harassment','privacy','danger','other'];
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
    const table = node('table');
    const head = node('tr');
    for (const key of headers) head.append(node('th',translate(key),{scope:'col'}));
    const thead = node('thead');
    thead.append(head);
    const body = node('tbody');
    for (const row of rows) {
      const tr = node('tr');
      for (const key of headers) {
        const value = row[key];
        const td = node('td');
        if (value instanceof Node) td.append(value);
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
        await api('/api/reports',json('POST',{...values,kind,id,request_id}));
        element.replaceChildren(node('p',translate('saved'),{role:'status'}));
      })];
  }

  function notices(cases, standalone = false, serverNow = Date.now()) {
    const section = node('section',null,{class:'thread-replies'});
    const clockOffset = serverNow - Date.now();
    for (const review of cases) {
      const item = node('article',null,{class:'thread-row'});
      item.append(node('h2',`${translate(review.status)} · #${targetLabel(review.target_kind,review.target_id)}`),
        node('p',`${translate('rule')} ${review.rule} / ${review.rule_version} · ${translate(review.action)}`));
      if (review.summary) item.append(node('p',review.summary,{class:'plain-text'}));
      if (review.evidence_summary) item.append(node('p',translate('evidence') + ' · ' + review.evidence_summary,{class:'plain-text'}));
      if (review.current_summary) item.append(node('p',review.current_summary,{class:'plain-text'}));
      const format = date => new Intl.DateTimeFormat(language,{dateStyle:'medium',timeStyle:'short'}).format(new Date(date));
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

  function publicPage(data, options) {
    const result = [node('h1',translate('public_log'))];
    if (options.has('case')) {
      result.push(data.rows.length ? notices(data.rows,true,data.server_now) : node('p',translate('empty')));
    } else {
      result.push(table(data.rows.map(row => ({
        id:row.id, target_id:targetLabel(row.target_kind,row.target_id), rule:row.rule, rule_version:row.rule_version,
        action:row.action,status:row.status,summary:row.summary,started_at:row.started_at,finalized_at:row.finalized_at,created_at:row.created_at,
        cases:row.case_id ? link('#'+row.case_id,`/moderation?case=${row.case_id}`) : '—',
      }))));
    }
    if (data.next) result.push(link(translate('older'),`/moderation?before=${data.next}`));
    return result;
  }

  function adminPage(data, section) {
    const heading = node('h1',translate('admin'));
    if (!data) return [heading, form([['password','password']], 'login', async values => {
      await api('/api/admin/session',json('POST',values));
      location.assign('/admin');
    })];
    const nav = node('nav',null,{class:'moderation-nav'});
    for (const name of sections) nav.append(link(translate(name),`/admin?section=${name}`));
    const logout = form([], 'logout', async () => {
      await api('/api/admin/session',json('DELETE'));
      location.assign('/admin');
    });
    const out = [heading,nav,logout,node('h2',translate(section))];
    const update = (endpoint, values) => api('/api/admin/'+endpoint,json('POST',values)).then(() => location.reload());
    if (section === 'overview') out.push(table([data.totals]),table(data.boards.map(row=>({...row,slug:link('/'+row.slug+'/', '/boards/'+row.slug)}))),node('p',translate('posting_mode')+' · '+translate(data.settings.posting_mode)));
    else if (section === 'settings') {
      for (const [key,value] of Object.entries(data)) {
        const options = key === 'posting_mode' ? ['closed','testing','public'] : 'number';
        out.push(form([[key,options,value]], 'save', values => update('settings',{key,value:values[key]})));
      }
    } else {
      if (section === 'cases') {
        out.push(node('p',translate('public_summary_help')));
        out.push(form([['action',['start','hide','purge']],['kind',['thread','reply']],['id','number'],
          ['rule'],['version'],['reason','textarea'],['evidence','textarea'],['summary','optional'],['public_evidence','optional'],['risk',risks]],
        'save',values => {
          if (values.action === 'purge' && !confirm(translate('confirm_delete'))) throw new Error('canceled');
          return update('cases',values);
        }));
        out.push(form([['id','number'],['action',['withdraw','re_review','delete']],['reason','textarea'],['summary','optional']],
          'save',values => {
            if (values.action === 'delete' && !confirm(translate('confirm_delete'))) throw new Error('canceled');
            return update('cases',{...values,summary:values.summary || undefined});
          }));
      }
      if (section === 'reports') out.push(form([['id','number']], 'resolve',values=>update('reports',values)));
      const rows = data.rows.map(row => {
        if (!['threads','replies','reports','cases'].includes(section)) return row;
        const kind = section === 'threads' ? 'thread' : section === 'replies' ? 'reply' : row.target_kind;
        const id = row.target_id ?? row.id;
        const display = node('div');
        const load = link(translate('inspect'),`/api/admin/target?kind=${kind}&id=${id}`);
        load.addEventListener('click', async event => {
          event.preventDefault();
          try {
            const target = await api(load.getAttribute('href'));
            display.replaceChildren(node('p',target.content,{class:'plain-text'}));
          } catch { display.replaceChildren(node('p',translate('empty'))); }
        });
        display.append(load);
        return {...row, inspect:display};
      });
      out.push(table(rows));
      if (data.next) out.push(link(translate('older'),`/admin?section=${section}&before=${data.next}`));
    }
    return out;
  }

  return { publicPage,adminPage,reportPage,reportLink,notices,sections };
}
