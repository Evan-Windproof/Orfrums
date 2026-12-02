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
  theme.textContent = dark ? '☀' : '◐';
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

function chrome() {
  document.documentElement.lang = language;
  const nav = select('#navigation');
  nav.setAttribute('aria-label', text('navigation'));
  nav.replaceChildren(...[['home', '/'], ['boards', '/boards'], ['rules', '/rules'], ['about', '/about']]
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
  select('#footer').replaceChildren(node('span', `Orfrums · ${text('footer')}`), link(text('rules'), '/rules'));
}

function name(board) {
  return language === 'zh-CN' ? board.name_zh : board.name_en;
}

function boardGrid(boards) {
  if (!boards.length) return node('p', text('emptyBoards'), { class: 'dim' });
  const grid = node('div', null, { class: 'boards' });
  for (const board of boards) {
    const card = link(null, `/boards/${encodeURIComponent(board.slug)}`, 'board');
    const heading = node('strong', name(board));
    const arrow = node('span', '↗', { class: 'board-arrow', 'aria-hidden': 'true' });
    const description = language === 'zh-CN' ? board.description_zh : board.description_en;
    card.append(heading, node('span', description, { class: 'dim' }), arrow);
    grid.append(card);
  }
  return grid;
}

function heading(label) {
  document.title = `${label} · Orfrums`;
  return node('h1', label);
}

function missing() {
  return [heading(text('missing')), node('p', text('missingBody')), link(text('browse'), '/boards', 'button')];
}

function metadata(thread) {
  const group = node('div', null, { class: 'meta' });
  group.append(node('span', `#${thread.id} · ${text('anonymous')}`));
  const format = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' });
  for (const [key, date] of [['published', thread.created_at], ['activity', thread.last_activity_at]]) {
    const field = node('span', `${text(key)} · `);
    field.append(node('time', format.format(new Date(date)), { datetime: date }));
    group.append(field);
  }
  group.append(node('span', `${text('replies')} · ${thread.reply_count}`));
  return group;
}

function postText(content) {
  const paragraph = node('p', null, { class: 'plain-text' });
  let offset = 0;
  for (const match of content.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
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
  head.append(heading(name(data.board)), link(text('new'), `${base}/new`, 'button'));
  const list = node('div');
  for (const thread of data.threads) {
    const row = node('article', null, { class: 'thread-row' });
    const title = node('h2');
    title.append(link(threadTitle(thread), `/threads/${thread.id}`));
    row.append(title, node('p', thread.excerpt + (thread.truncated ? '…' : ''), { class: 'plain-text' }), metadata(thread));
    list.append(row);
  }
  if (!data.threads.length) list.append(node('p', text('empty'), { class: 'dim' }));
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
  const counter = node('output', null, { id: 'post-count', for: 'post-content', class: 'dim' });
  const key = node('input', null, { id: 'posting-key', type: 'password', required: '', autocomplete: 'off', 'aria-describedby': 'key-help' });
  const status = node('p', '', { role: 'status' });
  const submit = node('button', text('submit'), { class: 'button', type: 'submit' });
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
    node('label', text('content'), { for: content.id }), content, counter,
    node('label', text('key'), { for: key.id }), key,
    node('small', text('keyHelp'), { id: 'key-help', class: 'dim' }), submit, status);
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
      const data = await api(`/api${base}/threads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key.value}` },
        body: JSON.stringify({ title: title.value, content: content.value }),
      });
      location.assign(`/threads/${data.id}`);
    } catch (error) {
      status.textContent = strings.errors[error.message] ?? text('loadError');
    } finally {
      submit.disabled = false;
    }
  });
  return [link(`← ${name(board)}`, base, 'breadcrumb'), heading(text('new')), form];
}

async function loadPage() {
  if (path === '/' || path === '/boards') return api('/api/boards');
  if (boardMatch) {
    const query = new URLSearchParams(location.search).getAll('page');
    const params = new URLSearchParams();
    if (!boardMatch[2]) for (const page of query) params.append('page', page);
    return api(`/api/boards/${boardMatch[1]}/threads?${params}`);
  }
  if (threadMatch) {
    const thread = await api(`/api/threads/${threadMatch[1]}`);
    const { boards } = await api('/api/boards');
    return { thread, board: boards.find(board => board.slug === thread.board_slug) };
  }
  return null;
}

function render(data, draft) {
  if (path === '/') {
    const hero = node('section', null, { class: 'hero' });
    hero.append(heading(text('headline')), node('p', text('intro')), link(text('browse'), '/boards', 'button'));
    return [hero, node('h2', text('communityBoards')), boardGrid(data.boards)];
  }
  if (path === '/boards') return [heading(text('boards')), boardGrid(data.boards)];
  if (path === '/rules') {
    const body = node('div', null, { class: 'prose' });
    body.append(node('p', text('draft'), { class: 'dim' }));
    for (const [title, description] of strings.policies) {
      const section = node('section');
      section.append(node('h2', title), node('p', description));
      body.append(section);
    }
    return [heading(text('rules')), body];
  }
  if (path === '/about') {
    const body = node('div', null, { class: 'prose' });
    body.append(node('p', text('aboutBody')), node('p', text('aboutRetention')));
    return [heading(text('about')), body];
  }
  if (boardMatch) return boardMatch[2] ? postForm(data.board, draft) : boardThreads(data);
  if (threadMatch) {
    const { thread, board } = data;
    const article = node('article', null, { class: 'thread-body' });
    article.append(heading(threadTitle(thread)), metadata(thread), postText(thread.content));
    return [link(`← ${board ? name(board) : text('boards')}`, board ? `/boards/${encodeURIComponent(board.slug)}` : '/boards', 'breadcrumb'), article];
  }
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
    main.replaceChildren(node('p', text('loading'), { role: 'status', class: 'dim' }));
    const data = await loadPage();
    if (version === renderVersion) main.replaceChildren(...render(data, draft));
  } catch (error) {
    if (version !== renderVersion) return;
    if (error.status === 404 && strings.missing) main.replaceChildren(...missing());
    else main.replaceChildren(node('p', text('loadError') || 'Orfrums · Service unavailable', { role: 'status' }));
  }
}

select('#language').addEventListener('click', () => {
  language = language === 'en' ? 'zh-CN' : 'en';
  localStorage.setItem('orfrums-language', language);
  refresh();
});
refresh();
