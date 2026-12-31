const $ = (sel) => document.querySelector(sel);
const api = window.rmyato;

// Показываем ошибки прямо в интерфейсе, а не только в консоли.
function reportError(e) {
  const msg = e?.message || String(e);
  console.error(e);
  const st = document.getElementById('status');
  if (st) st.textContent = 'Ошибка: ' + msg;
  const log = document.getElementById('log');
  if (log) log.textContent += `[UI ERROR] ${msg}\n`;
}
window.addEventListener('error', (e) => reportError(e.error || e.message));
window.addEventListener('unhandledrejection', (e) => reportError(e.reason));

// Ошибка в одном блоке не должна ломать подключение остальных кнопок.
function safe(name, fn) {
  try {
    fn();
  } catch (e) {
    reportError(new Error(`${name}: ${e.message}`));
  }
}

let settings = null;
let profiles = null;
let viewer = null;
let modOffset = 0;
let modLoading = false;
let modEnd = false;
let modQuery = '';
const MOD_PAGE = 20;
let contentType = 'mod';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function current() {
  return profiles.list[profiles.active];
}

// ---------------------------------------------------------------- navigation

function showPage(name) {
  document.querySelectorAll('.nav').forEach((b) => b.classList.toggle('active', b.dataset.page === name));
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === `page-${name}`));
  if (name === 'mods') {
    loadLocalMods();
    if (!$('#mod-list').children.length) loadMods(true);
  }
}

function setupNav() {
  document.querySelectorAll('.nav').forEach((b) => {
    b.addEventListener('click', () => showPage(b.dataset.page));
  });
  document.querySelectorAll('.tab').forEach((t) => {
    t.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
      $('#tab-catalog').classList.toggle('hidden', t.dataset.tab !== 'catalog');
      $('#tab-local').classList.toggle('hidden', t.dataset.tab !== 'local');
      if (t.dataset.tab === 'local') loadLocalMods();
    });
  });
  $('#btn-min').onclick = () => api.invoke('win:min');
  $('#btn-close').onclick = () => api.invoke('win:close');
  $('#btn-folder').onclick = () => api.invoke('shell:openFolder', profiles.active);
}

// ---------------------------------------------------------------- status & logs

function setStatus(text) {
  $('#status').textContent = text;
}

function appendLog(line) {
  const log = $('#log');
  log.textContent += line + '\n';
  if (log.textContent.length > 200000) {
    log.textContent = log.textContent.slice(-150000);
  }
  log.scrollTop = log.scrollHeight;
}

// ---------------------------------------------------------------- 3D skin

function initViewer() {
  if (typeof skinview3d === 'undefined') {
    throw new Error('skinview3d не загружен: проверьте путь к bundle в index.html');
  }
  viewer = new skinview3d.SkinViewer({
    canvas: $('#skin-canvas'),
    width: 240,
    height: 320,
  });
  viewer.animation = new skinview3d.WalkingAnimation();
  viewer.zoom = 0.9;
}

async function loadSkin(name) {
  $('#skin-name').textContent = name;
  if (!viewer) return;
  const url = await api.invoke('skin:get', name);
  // Скина нет (или аккаунта нет) => показываем noneskin.png из папки лаунчера.
  await viewer.loadSkin(url || 'noneskin.png');
}

// ---------------------------------------------------------------- profiles

function renderProfiles() {
  const sel = $('#profile-select');
  sel.innerHTML = '';
  for (const id of Object.keys(profiles.list)) {
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = profiles.list[id].name;
    sel.appendChild(opt);
  }
  sel.value = profiles.active;
  updateProfileInfo();
}

function updateProfileInfo() {
  const p = current();
  $('#profile-info').textContent = `Minecraft ${p.version} · ${p.loader} · играно ${formatPlaytime(p.playtime || 0)}`;
  refreshProfileIcon();
}

async function refreshProfileIcon() {
  const img = $('#profile-icon');
  const src = await api.invoke('profile:getIcon', profiles.active);
  img.src = src || '';
  img.classList.toggle('hidden', !src);
}

async function saveProfiles() {
  profiles = await api.invoke('profiles:set', profiles);
}

function fillVersionSelect(versions) {
  const sel = $('#new-version');
  sel.innerHTML = '';
  for (const v of versions) {
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = v;
    sel.appendChild(opt);
  }
}

function setupProfileControls() {
  $('#profile-select').onchange = async (e) => {
    profiles.active = e.target.value;
    await saveProfiles();
    updateProfileInfo();
    loadMods(true);
    loadLocalMods();
  };

  $('#btn-new').onclick = () => $('#new-profile').classList.toggle('hidden');

  $('#btn-create').onclick = async () => {
    const name = $('#new-name').value.trim();
    if (!name) return setStatus('Введите название сборки');
    if (profiles.list[name]) return setStatus('Сборка с таким названием уже есть');

    let folder = name.replace(/[^\w-]/g, '_').replace(/^_+|_+$/g, '') || 'Build';
    const used = new Set(Object.values(profiles.list).map((p) => p.folder));
    const base = folder;
    for (let i = 2; used.has(folder); i++) folder = `${base}_${i}`;

    profiles.list[name] = {
      name,
      version: $('#new-version').value,
      loader: $('#new-loader').value,
      folder,
    };
    profiles.active = name;
    await saveProfiles();
    $('#new-name').value = '';
    $('#new-profile').classList.add('hidden');
    renderProfiles();
    loadMods(true);
  };

  $('#btn-del').onclick = async () => {
    if (Object.keys(profiles.list).length <= 1) return setStatus('Нельзя удалить единственную сборку');
    if (!confirm(`Удалить сборку "${current().name}"? Файлы останутся на диске.`)) return;
    delete profiles.list[profiles.active];
    profiles.active = Object.keys(profiles.list)[0];
    await saveProfiles();
    renderProfiles();
  };

  $('#btn-icon').onclick = async () => {
    setStatus('Выбор иконки...');
    try {
      const changed = await api.invoke('profile:setIcon', profiles.active);
      if (changed) {
        await refreshProfileIcon();
        setStatus('Иконка сохранена');
      } else {
        setStatus('Выбор иконки отменён');
      }
    } catch (e) {
      setStatus(`Ошибка иконки: ${e.message}`);
    }
  };

  $('#btn-export').onclick = async () => {
    setStatus('Экспорт...');
    try {
      const file = await api.invoke('profile:export', profiles.active);
      setStatus(file ? `Сборка экспортирована: ${file}` : 'Экспорт отменён');
    } catch (e) {
      setStatus(`Ошибка экспорта: ${e.message}`);
    }
  };

  $('#btn-import').onclick = async () => {
    setStatus('Импорт...');
    try {
      const imported = await api.invoke('profile:import');
      if (imported) {
        profiles = imported;
        renderProfiles();
        loadMods(true);
        setStatus('Сборка импортирована');
      } else {
        setStatus('Импорт отменён');
      }
    } catch (e) {
      setStatus(`Ошибка импорта: ${e.message}`);
    }
  };

  $('#btn-import-form').onclick = () => $('#btn-import').click();

  $('#btn-play').onclick = async () => {
    $('#btn-play').disabled = true;
    setStatus('Запуск...');
    try {
      await api.invoke('game:play', profiles.active);
    } catch (e) {
      $('#btn-play').disabled = false;
      setStatus(e.message);
    }
  };
}

// ---------------------------------------------------------------- account

function refreshAccount() {
  const a = settings.account;
  $('#account-info').textContent = a ? `Ely.by: ${a.name}` : `Оффлайн: ${settings.offlineName}`;
  $('#ely-state').textContent = a ? `Вход выполнен: ${a.name}` : 'Не авторизован';
  $('#btn-open-ely').classList.toggle('hidden', !!a);
  $('#btn-logout').classList.toggle('hidden', !a);
  if (a) {
    loadSkin(a.name);
  } else {
    $('#skin-name').textContent = 'Без аккаунта';
    if (viewer) viewer.loadSkin('noneskin.png');
  }
}

function fillSettingsForm() {
  $('#set-ram').value = settings.ram;
  $('#set-width').value = settings.width;
  $('#set-height').value = settings.height;
  $('#set-nick').value = settings.offlineName;
  $('#set-java').value = settings.javaPath || '';
  $('#set-theme').value = settings.theme || 'newyear';
  $('#set-hotkey').value = settings.hotkey || 'Ctrl+Alt+L';
  $('#set-autostart').checked = !!settings.autostart;
  $('#set-startsound').checked = settings.startSound !== false;

}

function setupSettings() {
  fillSettingsForm();

  $('#btn-save-settings').onclick = async () => {
    settings = await api.invoke('settings:set', {
      ram: Number($('#set-ram').value),
      width: Number($('#set-width').value),
      height: Number($('#set-height').value),
      offlineName: $('#set-nick').value.trim() || 'Player',
      javaPath: $('#set-java').value.trim(),
      theme: $('#set-theme').value,
      hotkey: $('#set-hotkey').value.trim() || 'Ctrl+Alt+L',
      autostart: $('#set-autostart').checked,
      startSound: $('#set-startsound').checked,

    });
    applyTheme(settings.theme);
    $('#settings-msg').textContent = 'Настройки сохранены';
    refreshAccount();
  };

  $('#btn-ely-login').onclick = async () => {
    $('#settings-msg').textContent = 'Вход...';
    try {
      settings.account = await api.invoke(
        'account:ely',
        $('#ely-login').value.trim(),
        $('#ely-pass').value
      );
      $('#ely-pass').value = '';
      $('#settings-msg').textContent = 'Вход выполнен';
      refreshAccount();
    } catch (e) {
      $('#settings-msg').textContent = e.message;
    }
  };

  $('#btn-ely-logout').onclick = async () => {
    await api.invoke('account:logout');
    settings.account = null;
    refreshAccount();
  };
}

// ---------------------------------------------------------------- mods

function selectItem(list, el) {
  list.querySelectorAll('.mod-item').forEach((x) => x.classList.toggle('selected', x === el));
}

function addModItem(m) {
  const el = document.createElement('div');
  el.className = 'mod-item';
  el.dataset.id = m.project_id;
  el.innerHTML = `
    <img alt="">
    <div>
      <b>${esc(m.title)}</b>
      <p>${esc(m.description)}</p>
    </div>`;
  const img = el.querySelector('img');
  if (m.icon_url) img.src = m.icon_url;
  else img.remove();
  img.onerror = () => img.remove();

  el.onclick = () => selectItem($('#mod-list'), el);
  $('#mod-list').appendChild(el);
}

async function loadMods(reset) {
  if (modLoading) return;
  if (!reset && modEnd) return;

  if (reset) {
    modOffset = 0;
    modEnd = false;
    modQuery = $('#mod-search').value.trim();
    $('#mod-list').innerHTML = '';
  }

  modLoading = true;
  try {
    const p = current();
    const hits = await api.invoke('mods:search', {
      query: modQuery,
      mc: p.version,
      loader: p.loader,
      offset: modOffset,
      type: contentType,
    });
    modOffset += hits.length;
    modEnd = hits.length < MOD_PAGE;
    hits.forEach(addModItem);
    if (reset && !hits.length) {
      $('#mod-list').innerHTML = '<div class="muted pad">Ничего не найдено</div>';
    }
  } catch (e) {
    $('#mods-msg').textContent = `Ошибка поиска: ${e.message}`;
  } finally {
    modLoading = false;
  }
}

async function loadLocalMods() {
  const list = $('#local-list');
  list.innerHTML = '';
  const files = await api.invoke('mods:list', profiles.active, contentType);
  if (!files.length) {
    list.innerHTML = '<div class="muted pad">Модов пока нет</div>';
    return;
  }
  for (const f of files) {
    const el = document.createElement('div');
    el.className = 'mod-item';
    el.dataset.file = f;
    el.textContent = f;
    el.onclick = () => selectItem(list, el);
    list.appendChild(el);
  }
}

function setupMods() {
  $('#btn-mod-search').onclick = () => loadMods(true);
  $('#mod-search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') loadMods(true);
  });
  $('#mod-list').addEventListener('scroll', (e) => {
    const el = e.target;
    if (el.scrollTop + el.clientHeight > el.scrollHeight - 80) loadMods(false);
  });

  $('#btn-mod-dl').onclick = async () => {
    const sel = document.querySelector('#mod-list .mod-item.selected');
    if (!sel) return ($('#mods-msg').textContent = 'Выберите мод из списка');
    const p = current();
    $('#mods-msg').textContent = 'Загрузка...';
    try {
      $('#mods-msg').textContent = await api.invoke('mods:download', {
        projectId: sel.dataset.id,
        mc: p.version,
        loader: p.loader,
        profileId: profiles.active,
        type: contentType,
      });
      loadLocalMods();
    } catch (e) {
      $('#mods-msg').textContent = e.message;
    }
  };

  $('#btn-mod-del').onclick = async () => {
    const sel = document.querySelector('#local-list .mod-item.selected');
    if (!sel) return;
    if (!confirm(`Удалить ${sel.dataset.file}?`)) return;
    await api.invoke('mods:delete', profiles.active, sel.dataset.file, contentType);
    loadLocalMods();
  };

  $('#btn-mod-open').onclick = () => api.invoke('shell:openFolder', profiles.active);

  $('#content-type').onchange = (e) => {
    contentType = e.target.value;
    loadMods(true);
    loadLocalMods();
  };

  $('#btn-map-import').onclick = async () => {
    try {
      const name = await api.invoke('maps:import', profiles.active);
      $('#mods-msg').textContent = name ? `Карта "${name}" импортирована` : '';
    } catch (e) {
      $('#mods-msg').textContent = `Ошибка импорта: ${e.message}`;
    }
  };
}

// ---------------------------------------------------------------- logs

function setupLogs() {
  $('#btn-log-clear').onclick = () => { $('#log').textContent = ''; };
}

// ---------------------------------------------------------------- account UI (главная страница)

function setupAccount() {
  const modal = $('#ely-modal');
  const close = () => {
    modal.classList.add('hidden');
    $('#modal-pass').value = '';
  };
  const open = () => {
    $('#modal-msg').textContent = '';
    modal.classList.remove('hidden');
    $('#modal-login').focus();
  };

  $('#btn-open-ely').onclick = open;
  $('#btn-modal-cancel').onclick = close;
  modal.addEventListener('click', (e) => {
    if (e.target === modal) close();
  });

  $('#btn-modal-login').onclick = async () => {
    const login = $('#modal-login').value.trim();
    const pass = $('#modal-pass').value;
    if (!login || !pass) {
      $('#modal-msg').textContent = 'Введите логин и пароль';
      return;
    }
    $('#modal-msg').textContent = 'Вход...';
    try {
      settings.account = await api.invoke('account:ely', login, pass);
      close();
      refreshAccount();
    } catch (e) {
      $('#modal-msg').textContent = e.message;
    }
  };

  $('#btn-logout').onclick = async () => {
    await api.invoke('account:logout');
    settings.account = null;
    refreshAccount();
  };
}

// ---------------------------------------------------------------- снег (новогодняя тема)

function setupSnow() {
  const canvas = document.getElementById('snow');
  const ctx = canvas.getContext('2d');

  const resize = () => {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  };
  resize();
  window.addEventListener('resize', resize);

  const flakes = Array.from({ length: 80 }, () => ({
    x: Math.random() * canvas.width,
    y: Math.random() * canvas.height,
    r: 1 + Math.random() * 2.5,
    speed: 0.5 + Math.random() * 1.2,
    phase: Math.random() * Math.PI * 2,
  }));

  const frame = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (document.documentElement.dataset.theme === 'newyear') {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      for (const f of flakes) {
        f.phase += 0.01;
        f.y += f.speed;
        f.x += Math.sin(f.phase) * 0.6;
        if (f.y > canvas.height) {
          f.y = -5;
          f.x = Math.random() * canvas.width;
        }
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    requestAnimationFrame(frame);
  };
  frame();
}

// ---------------------------------------------------------------- тема и соглашение

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme || 'newyear';
}

// readOnly = true: открыто из настроек, просто читаем, без принятия и выхода.
function openEula(readOnly) {
  $('#eula-modal').classList.remove('hidden');
  $('#btn-eula-accept').classList.toggle('hidden', readOnly);
  $('#btn-eula-decline').classList.toggle('hidden', readOnly);
  $('#btn-eula-close').classList.toggle('hidden', !readOnly);
}

function setupEula() {
  const modal = $('#eula-modal');

  $('#btn-eula-accept').onclick = async () => {
    settings = await api.invoke('settings:set', { eulaAccepted: true });
    modal.classList.add('hidden');
  };
  $('#btn-eula-decline').onclick = () => api.invoke('win:close');
  $('#btn-eula-close').onclick = () => modal.classList.add('hidden');

  if (!settings.eulaAccepted) openEula(false);
}

// ---------------------------------------------------------------- статистика и «Что нового»

function formatPlaytime(ms) {
  const totalMin = Math.floor(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h} ч ${m} мин` : `${m} мин`;
}

// Список изменений по версиям. Новую версию добавляйте сюда перед публикацией.
const CHANGELOG = {
  '1.8.0': [
    'Звук при запуске лаунчера',
    'Автозапуск с Windows и запуск сразу в трей',
    'Русский язык в Minecraft по умолчанию',
    'Статистика времени игры для каждой сборки',
    'Заставка при запуске с проверкой обновлений',
  ],
  '1.7.0': [
    'Автообновление лаунчера',
    'Статус в Discord: «Сидит в главном меню»',
    'Темы оформления: фиолетовая, зелёная, синяя',
    'Пиксельный интерфейс',
  ],
};

async function setupNews() {
  const info = await api.invoke('app:info');
  const version = info.version;
  // Показываем только после принятия соглашения и только один раз на версию.
  if (!settings.eulaAccepted || settings.lastSeenVersion === version) return;

  const items = CHANGELOG[version] || ['Исправления и улучшения'];
  $('#news-title').textContent = `Что нового в ${version}`;
  const list = $('#news-list');
  list.innerHTML = '';
  for (const text of items) {
    const li = document.createElement('li');
    li.textContent = text;
    list.appendChild(li);
  }
  $('#news-modal').classList.remove('hidden');

  $('#btn-news-ok').onclick = async () => {
    settings = await api.invoke('settings:set', { lastSeenVersion: version });
    $('#news-modal').classList.add('hidden');
  };
}

// ---------------------------------------------------------------- звук запуска

async function playStartSound() {
  if (settings.startSound === false) return;
  await new Audio('start.mp3').play();
}

// ---------------------------------------------------------------- обновления

function setupUpdates() {
  const bar = $('#update-bar');
  const text = $('#update-text');
  const btn = $('#btn-update');

  api.on('update:status', (s) => {
    if (s.state === 'available') {
      bar.classList.remove('hidden');
      btn.classList.add('hidden');
      text.textContent = `Найдена версия ${s.version}, загружаем...`;
    } else if (s.state === 'downloading') {
      bar.classList.remove('hidden');
      btn.classList.add('hidden');
      text.textContent = `Загрузка обновления: ${s.percent}%`;
    } else if (s.state === 'ready') {
      bar.classList.remove('hidden');
      btn.classList.remove('hidden');
      text.textContent = `Обновление ${s.version} готово к установке`;
    } else if (s.state === 'error') {
      // Ошибки обновления не мешают работе: пишем в логи и не показываем полоску.
      bar.classList.add('hidden');
      appendLog(`[UPDATE] ${s.message}`);
    }
  });

  btn.onclick = () => api.invoke('update:install');
}

// ---------------------------------------------------------------- init

async function init() {
  if (!api) {
    alert('Preload не загрузился. Проверьте webPreferences.preload в main.js');
    return;
  }

  safe('nav', setupNav);

  try {
    settings = await api.invoke('settings:get');
    profiles = await api.invoke('profiles:get');
  } catch (e) {
    return reportError(e);
  }

  applyTheme(settings.theme);
  safe('viewer', initViewer);
  safe('profiles', () => { renderProfiles(); setupProfileControls(); });
  safe('settings', setupSettings);
  safe('mods', setupMods);
  safe('logs', setupLogs);
  safe('account-ui', setupAccount);
  safe('eula', setupEula);
  safe('updates', setupUpdates);
  safe('snow', setupSnow);
  setupNews().catch(reportError);
  playStartSound().catch((e) => appendLog(`[SOUND] ${e.message}`));

  try {
    fillVersionSelect(await api.invoke('meta:versions'));
  } catch (e) {
    reportError(e);
  }

  safe('account', refreshAccount);
  loadMods(true);

  api.on('game:log', (line) => appendLog(line));
  api.on('game:progress', (p) => {
    const pct = p.total ? Math.round((p.task / p.total) * 100) : 0;
    $('#bar').style.width = `${pct}%`;
    setStatus(`${p.type}: ${p.task}/${p.total}`);
  });
  api.on('game:exit', async (code) => {
    profiles = await api.invoke('profiles:get');
    updateProfileInfo();
    $('#btn-play').disabled = false;
    $('#bar').style.width = '0%';
    setStatus(`Игра завершена (код ${code})`);
  });
}

init();