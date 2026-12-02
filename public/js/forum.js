import { verifySubmission } from './security.js';
import { localTime } from "./time.js";
import { moderationUI } from './moderation.js';

const select = selector => document.querySelector(selector);
const main = select('#main');
const path = location.pathname;
const boardMatch = path.match(/^\/boards\/([a-z0-9][a-z0-9-]{0,63})(?:\/(new))?$/);
const threadMatch = path.match(/^\/threads\/([1-9][0-9]*)$/);
const themeMedia = matchMedia('(prefers-color-scheme: dark)');
let language = localStorage.getItem('orfrums-language') === 'zh-CN' ? 'zh-CN' : 'en';
let strings = {};
let renderVersion = 0;
const text = (key, values = {}) => (strings[key] ?? '').replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');

function node(tag, content, attrs = {}) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
  if (content != null) element.textContent = content;
  return element;
}

function link(label, href, className) {
  const anchor = node('a', label, { href });
  if (className) anchor.className = className;
  return anchor;
}

function updateThemeLabel() {
  const theme = select('#theme');
  const dark = document.documentElement.dataset.theme === 'dark' ||
    (!document.documentElement.dataset.theme && themeMedia.matches);
  theme.textContent = text(dark ? 'lightTheme' : 'darkTheme');
  theme.setAttribute('aria-label', text('theme'));
  theme.setAttribute('aria-pressed', String(dark));
  theme.title = text('theme');
}

const savedTheme = localStorage.getItem('orfrums-theme');
if (['dark', 'light'].includes(savedTheme)) document.documentElement.dataset.theme = savedTheme;
themeMedia.addEventListener('change', updateThemeLabel);
select('#theme').addEventListener('click', () => {
  const next = select('#theme').getAttribute('aria-pressed') === 'true' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('orfrums-theme', next);
  updateThemeLabel();
});

class ApiError extends Error {
  constructor(code, status) {
    super(code);
    this.status = status;
  }
}

async function api(url, options) {
  const response = await fetch(url, options);
  const result = await response.json();
  if (!response.ok || !result.ok) throw new ApiError(result.error?.code, response.status);
  return result.data;
}

function verification(form, action) {
  return verifySubmission(form,action,language,()=>api('/api/security'));
}

function chrome() {
  document.documentElement.lang = language;
  const nav = select('#navigation');
  nav.setAttribute('aria-label', text('navigation'));
  nav.replaceChildren(...[['home', '/'], ['boards', '/boards'], ['rules', '/rules'], ['about', '/about'], ['mod_public_log', '/moderation']]
    .map(([key, url]) => {
      const anchor = link(text(key), url);
      if (path === url) anchor.setAttribute('aria-current', 'page');
      else if (key === 'boards' && (boardMatch || threadMatch)) anchor.setAttribute('aria-current', 'location');
      return anchor;
    }));
  const languageButton = select('#language');
  languageButton.textContent = language === 'en' ? '中文' : 'English';
  languageButton.lang = language === 'en' ? 'zh-CN' : 'en';
  updateThemeLabel();
  select('#footer').replaceChildren(node('span', `Orfrums · ${text('footer')}`), link(text('rules'), '/rules'), link(text('privacyPolicy'),'/privacy'));
}

function name(board) {
  return language === 'zh-CN' ? board.name_zh : board.name_en;
}

function boardList(boards) {
  if (!boards.length) return node('p', text('emptyBoards'));
  const list = node('ul', null, { class: 'boards' });
  for (const board of boards) {
    const item = node('li');
    item.append(link(`/${board.slug}/ — ${name(board)}`, `/boards/${encodeURIComponent(board.slug)}`));
    list.append(item);
  }
  return list;
}

function heading(label) {
  document.title = `${label} · Orfrums`;
  return node('h1', label);
}

function missing() {
  return [heading(text('missing')), node('p', text('missingBody')), link(text('browse'), '/boards')];
}

function metadata(thread) {
  const group = node('div', null, { class: 'meta' });
  group.append(node('span', `#${thread.id} · ${text('anonymous')}`));
  for (const [key, date] of [['published', thread.created_at], ['activity', thread.last_activity_at]]) {
    const field = node('span', `${text(key)} · `);
    field.append(node('time', localTime(date), { datetime: date }));
    group.append(field);
  }
  group.append(node('span', `${text('replies')} · ${thread.reply_count}`));
  return group;
}

function postText(content, references) {
  const paragraph = node('p', null, { class: 'plain-text' });
  let offset = 0;
  for (const match of content.matchAll(/https?:\/\/[^\s<>"']+|>>[tr]?[0-9]+/gi)) {
    if (match[0].startsWith('>>')) {
      if (!references) continue;
      const number = match[0].slice(2).toLowerCase();
      const id = Number(number.replace(/^[tr]/, ''));
      const target = number.startsWith('t')
        ? (id === references.thread ? '#t' + id : null)
        : (references.replies.has(id) ? `/threads/${references.thread}?reply=${id}#r${id}` : null);
      paragraph.append(content.slice(offset, match.index));
      paragraph.append(target ? link(match[0], target) : node('span', `${match[0]} (${text('missingReference')})`));
      offset = match.index + match[0].length;
      continue;
    }
    const candidate = match[0].replace(/[.,!?;:)\]。，！？]+$/u, '');
    let url;
    try { url = new URL(candidate); } catch { continue; }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
    paragraph.append(content.slice(offset, match.index));
    const anchor = link(candidate, url.href);
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer nofollow ugc';
    paragraph.append(anchor);
    offset = match.index + candidate.length;
  }
  paragraph.append(content.slice(offset));
  return paragraph;
}

function threadTitle(thread) {
  return thread.title || text('untitled', { id: thread.id });
}

function boardThreads(data) {
  const base = `/boards/${encodeURIComponent(data.board.slug)}`;
  const head = node('div', null, { class: 'section-head' });
  head.append(heading(name(data.board)), link(text('new'), `${base}/new`));
  const list = node('div');
  for (const thread of data.threads) {
    const row = node('article', null, { class: 'thread-row' });
    const title = node('h2');
    title.append(link(threadTitle(thread), `/threads/${thread.id}`));
    row.append(title, node('p', thread.excerpt + (thread.truncated ? '…' : ''), { class: 'plain-text' }), metadata(thread));
    list.append(row);
  }
  if (!data.threads.length) list.append(node('p', text('empty')));
  const paging = node('nav', null, { class: 'pagination', 'aria-label': text('pagination') });
  for (let index = 1; index <= data.pages; index++) {
    paging.append(index === data.page
      ? node('span', index, { 'aria-current': 'page' })
      : link(index, `${base}?page=${index}`));
  }
  return [link(`← ${text('boards')}`, '/boards', 'breadcrumb'), head, list, paging];
}

function postForm(board, draft) {
  const base = `/boards/${encodeURIComponent(board.slug)}`;
  const form = node('form');
  const title = node('input', null, { id: 'post-title', type: 'text' });
  const content = node('textarea', null, { id: 'post-content', required: '', 'aria-describedby': 'post-count' });
  const counter = node('output', null, { id: 'post-count', for: 'post-content' });
  const status = node('p', '', { role: 'status' });
  const submit = node('button', text('submit'), { type: 'submit' });
  title.value = draft?.title ?? '';
  content.value = draft?.content ?? '';

  const count = () => {
    const size = Array.from(content.value).length;
    counter.textContent = `${size} / 2000`;
    content.setCustomValidity(size > 2000 ? strings.errors.content_too_long : '');
  };
  content.addEventListener('input', count);
  count();

  form.append(node('label', text('title'), { for: title.id }), title,
    node('label', text('content'), { for: content.id }), content, counter, ruleNotice(), submit, status);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!content.value.trim()) {
      status.textContent = strings.errors.invalid_content;
      return;
    }
    if (Array.from(title.value).length > 120) {
      status.textContent = strings.errors.invalid_title;
      return;
    }
    submit.disabled = true;
    status.textContent = text('sending');
    try {
      const token = crypto.getRandomValues(new Uint8Array(32));
      const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
      const hash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', token)));
      const verified = await verification(form,'thread');
      const data = await api(`/api${base}/threads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.value, content: content.value, ownership_hash: hash, verification: verified }),
      });
      try { localStorage.setItem(`orfrums-owner-${data.id}`, hex(token)); } catch { /* Posting still succeeded. */ }
      location.assign(`/threads/${data.id}`);
    } catch (error) {
      status.textContent = strings.errors[error.message] ?? text('loadError');
    } finally {
      submit.disabled = false;
    }
  });
  return [link(`← ${name(board)}`, base, 'breadcrumb'), heading(text('new')), form];
}

let rulesCatalog;
const mod = () => moderationUI({node,link,text,api,language,verification,rules:rulesCatalog?.[language]});

function ruleNotice() {
  const paragraph = node('p');
  if (language === 'zh-CN') paragraph.append('发布内容即表示你同意遵守 Orfrums ',link('社区规则','/rules'),'。');
  else paragraph.append('By posting, you agree to follow the Orfrums ',link('Community Rules','/rules'),'.');
  paragraph.append(' ', node('small',text('ownershipWarning')));
  return paragraph;
}

function markdownBlocks(source) {
  const fragment = document.createDocumentFragment();
  let list;
  let table;
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '---') { list = null; table = null; continue; }
    if (trimmed.startsWith('|')) {
      if (/^\|[- :|]+\|$/.test(trimmed)) continue;
      if (!table) { table = node('table'); fragment.append(table); }
      const row = node('tr');
      for (const cell of trimmed.slice(1,-1).split('|')) row.append(node('td',cell.trim()));
      table.append(row); continue;
    }
    table = null;
    if (trimmed.startsWith('- ')) {
      if (!list) { list = node('ul'); fragment.append(list); }
      list.append(node('li',trimmed.slice(2))); continue;
    }
    list = null;
    const heading = trimmed.match(/^# (.+)$/);
    if (heading) { fragment.append(node('h2',heading[1])); continue; }
    fragment.append(node('p',trimmed.replace(/\*\*/g,'')));
  }
  return fragment;
}

function rulesPage(rules) {
  const body = node('div',null,{class:'prose'});
  const toc = node('nav',null,{'aria-label':language === 'zh-CN' ? '章节目录' : 'Contents'});
  const list = node('ul');
  for (let i=0;i<rules.chapters.length;i++) {
    const item = node('li');
    item.append(link(rules.chapters[i].title,'#chapter-'+(i+1)));
    list.append(item);
  }
  const appendix = node('li');
  appendix.append(link(language === 'zh-CN' ? '附录与结语' : 'Appendix and closing','#appendix'));
  list.append(appendix);
  toc.append(list);
  const status = rules.effectiveDate
    ? (language === 'zh-CN' ? '生效日期：' : 'Effective date: ') + rules.effectiveDate
    : (language === 'zh-CN' ? '草案 · 尚未生效 · 生效日期待负责人确认' : 'Draft · Not effective · Effective date awaits owner confirmation');
  body.append(node('p',rules.version+' · '+status),toc);
  rules.chapters.forEach((chapter,index) => {
    const section = node('section',null,{id:'chapter-'+(index+1)});
    section.append(node('h2',chapter.title));
    for (const clause of chapter.clauses) {
      const block = node('article',null,{id:'rule-'+clause.id.replace('.','-')});
      block.append(node('h3',clause.id+' — '+clause.heading),markdownBlocks(clause.body));
      section.append(block);
    }
    body.append(section);
  });
  const end = node('section',null,{id:'appendix'});
  end.append(markdownBlocks(rules.appendix));
  body.append(end);
  return [heading(language === 'zh-CN' ? 'Orfrums 社区规则' : 'Orfrums Community Rules'),body];
}

async function loadPage() {
  if (path === '/rules' || path === '/admin' || path === '/moderation') {
    const response = await fetch('/rules/v1.0.json');
    if (!response.ok) throw new Error('Rules unavailable');
    rulesCatalog = await response.json();
  }
  if (path === '/rules') {
    const requested = new URLSearchParams(location.search).get('version');
    if (requested && requested !== rulesCatalog[language].version) throw new ApiError('not_found',404);
    return rulesCatalog[language];
  }
  const parameters = new URLSearchParams(location.search);
  if (path === '/moderation') return api('/api/moderation?' + parameters);
  if (path === '/admin') {
    const section = mod().sections.includes(parameters.get('section')) ? parameters.get('section') : 'overview';
    try { return { section, data: await api('/api/admin/' + section + '?' + parameters) }; }
    catch (error) { if (error.status === 403) return {section,data:null}; throw error; }
  }
  if (path === '/' || path === '/boards') return api('/api/boards');
  if (boardMatch) {
    const query = new URLSearchParams(location.search).getAll('page');
    const params = new URLSearchParams();
    if (!boardMatch[2]) for (const page of query) params.append('page', page);
    return api(`/api/boards/${boardMatch[1]}/threads?${params}`);
  }
  if (threadMatch) {
    const thread = await api(`/api/threads/${threadMatch[1]}`);
    const query = new URLSearchParams(location.search);
    const reply = query.get('reply');
    const pagination = new URLSearchParams(reply === null ? { page: query.get('page') ?? '1' } : { target: reply });
    const [{ boards }, replies, moderation] = await Promise.all([
      api('/api/boards'), api(`/api/threads/${thread.id}/replies?${pagination}`), api(`/api/moderation?thread=${thread.id}`),
    ]);
    return { thread, board: boards.find(board => board.slug === thread.board_slug), replies, moderation };
  }
  return null;
}

let replyDraft = '';
let replyAttempt;
let replySending = false;

function threadDetail({ thread, board, replies, moderation }) {
  const root = `/threads/${thread.id}`;
  const references = { thread: thread.id, replies: new Set(replies.reply_ids) };
  const locked = replies.status === 'locked';
  const available = !locked && replies.total < replies.limit;
  const form = node('form', null, { id: 'reply-form' });
  const input = node('textarea', null, { id: 'reply-content', required: '', 'aria-describedby': 'reply-count' });
  const count = node('output', '', { id: 'reply-count', for: input.id });
  const status = node('p', '', { role: 'status' });
  const submit = node('button', text('submitReply'), { type: 'submit' });
  input.value = replyDraft;
  input.disabled = replySending;
  submit.disabled = replySending;
  const update = () => {
    replyDraft = input.value;
    const length = Array.from(input.value).length;
    count.textContent = `${length} / 2000`;
    input.setCustomValidity(length > 2000 ? strings.errors.content_too_long : '');
  };
  input.addEventListener('input', update);
  update();
  form.append(node('label', text('replyText'), { for: input.id }), input, count, ruleNotice(), submit, status);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (replySending) return;
    if (!input.value.trim()) {
      status.textContent = strings.errors.invalid_content;
      return;
    }
    if (replyAttempt?.content !== input.value) replyAttempt = { content: input.value, id: crypto.randomUUID() };
    replySending = submit.disabled = input.disabled = true;
    status.textContent = text('sending');
    try {
      const headers = { 'Content-Type': 'application/json' };
      const token = localStorage.getItem(`orfrums-owner-${thread.id}`);
      if (token) headers['X-Thread-Ownership'] = token;
      const replyOwner = crypto.getRandomValues(new Uint8Array(32));
      const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      if (!replyAttempt.owner) replyAttempt.owner = hex(replyOwner);
      const rawOwner = Uint8Array.from(replyAttempt.owner.match(/../g), value => parseInt(value, 16));
      const ownershipHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', rawOwner)));
      const verified = await verification(form,'reply');
      const reply = await api(`/api${root}/replies`, {
        method: 'POST', headers,
        body: JSON.stringify({ content: replyAttempt.content, request_id: replyAttempt.id, ownership_hash: ownershipHash, verification: verified }),
      });
      try { localStorage.setItem(`orfrums-reply-owner-${reply.id}`, replyAttempt.owner); } catch { /* Reply still succeeded. */ }
      replyDraft = '';
      location.href = `${root}?reply=${reply.id}#r${reply.id}`;
    } catch (error) {
      status.textContent = strings.errors[error.message] ?? text('loadError');
      replySending = submit.disabled = input.disabled = false;
    }
  });

  function quote(ref) {
    if (!available) return node('span', null);
    const anchor = link(text('quoteReply'), '#reply-form');
    anchor.addEventListener('click', event => {
      event.preventDefault();
      if (replySending) return;
      const start = input.selectionStart;
      const insertion = `${start && input.value[start - 1] !== '\n' ? '\n' : ''}>>${ref}\n`;
      input.setRangeText(insertion, start, input.selectionEnd, 'end');
      update();
      input.focus();
    });
    return anchor;
  }

  const article = node('article', null, { class: 'thread-body', id: 't' + thread.id });
  thread.reply_count = replies.total;
  article.append(heading(threadTitle(thread)), metadata(thread), postText(thread.content, references), quote('t' + thread.id), ' ', mod().reportLink('thread',thread.id));
  const section = node('section', null, { class: 'thread-replies' });
  section.append(node('h2', `${text('replies')} (${replies.total})`));
  if (replies.target_missing) section.append(node('p', text('missingReference'), { role: 'status' }));
  for (const reply of replies.replies) {
    const row = node('article', null, { class: 'thread-row', id: 'r' + reply.id });
    const meta = node('div', null, { class: 'meta' });
    meta.append(link(`#r${reply.id}`, `#r${reply.id}`),
      node('span', text(reply.is_op ? 'anonymousOp' : 'anonymous')),
      node('time', localTime(reply.created_at), { datetime: reply.created_at }),
      quote('r' + reply.id), mod().reportLink('reply',reply.id));
    row.append(meta, postText(reply.content, references));
    section.append(row);
  }
  if (replies.pages > 1) {
    const pages = node('nav', null, { class: 'pagination', 'aria-label': text('replies') });
    for (let page = 1; page <= replies.pages; page++) {
      pages.append(page === replies.page ? node('span', page, { 'aria-current': 'page' }) : link(page, `${root}?page=${page}`));
    }
    section.append(pages);
  }
  section.append(available ? form : node('p', strings.errors[locked ? 'thread_locked' : 'reply_limit']));
  return [link(`← ${board ? name(board) : text('boards')}`, board ? `/boards/${encodeURIComponent(board.slug)}` : '/boards', 'breadcrumb'), article, ...(moderation.rows.length ? [mod().notices(moderation.rows,false,moderation.server_now)] : []), section];
}

function render(data, draft) {
  if (path === '/privacy') {
    const section = node('div',null,{class:'prose'});
    for (const passage of strings.privacySections) section.append(node('p',passage));
    return [heading(text('privacyPolicy')),section];
  }
  if (path === '/moderation') return mod().publicPage(data,new URLSearchParams(location.search));
  if (path === '/admin') return mod().adminPage(data.data,data.section);
  if (path === '/report') return mod().reportPage();
  if (path === '/') {
    document.title = 'Orfrums';
    return [node('p', text('intro')), node('h1', text('communityBoards')), boardList(data.boards)];
  }
  if (path === '/boards') return [heading(text('boards')), boardList(data.boards)];
  if (path === '/rules') return rulesPage(data);
  if (path === '/about') {
    const body = node('div', null, { class: 'prose' });
    body.append(node('p', text('aboutBody')), node('p', text('aboutRetention')));
    const source = node('p');
    source.append(link(text('aboutLicense'),'https://github.com/Evan-Windproof/Orfrums/blob/main/LICENSE'), ' · ',
      link('GitHub','https://github.com/Evan-Windproof/Orfrums'), ' · ',
      link('orfrums.evanwindproof.top','https://orfrums.evanwindproof.top/'));
    body.append(source);
    return [heading(text('about')), body];
  }
  if (boardMatch) return boardMatch[2] ? postForm(data.board, draft) : boardThreads(data);
  if (threadMatch) return threadDetail(data);
  return missing();
}

async function refresh() {
  const version = ++renderVersion;
  const draft = { title: select('#post-title')?.value, content: select('#post-content')?.value };
  try {
    const response = await fetch(`/locales/${language}.json`);
    if (!response.ok) throw new Error('Locale unavailable');
    const locale = await response.json();
    if (version !== renderVersion) return;
    strings = locale;
    chrome();
    main.replaceChildren(node('p', text('loading'), { role: 'status' }));
    const data = await loadPage();
    if (version === renderVersion) {
      main.replaceChildren(...render(data, draft));
      const anchor = location.hash.slice(1);
      if (/^(?:[tr][1-9][0-9]*|rule-[0-9]+-[0-9]+|chapter-[1-8]|appendix)$/.test(anchor)) document.getElementById(anchor)?.scrollIntoView();
    }
  } catch (error) {
    if (version !== renderVersion) return;
    if (error.status === 404 && strings.missing) main.replaceChildren(...missing());
    else main.replaceChildren(node('p', text('loadError') || 'Orfrums · Service unavailable', { role: 'status' }));
  }
}

select('#language').addEventListener('click', () => {
  if (replySending) return;
  language = language === 'en' ? 'zh-CN' : 'en';
  localStorage.setItem('orfrums-language', language);
  refresh();
});
refresh();
