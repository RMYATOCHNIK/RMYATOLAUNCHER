const { app, BrowserWindow, ipcMain, shell, safeStorage, dialog, Tray, Menu, globalShortcut, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const AdmZip = require('adm-zip');
const { autoUpdater } = require('electron-updater');
const { Client } = require('minecraft-launcher-core');

// Та же папка, что и в Python-версии, чтобы использовать уже скачанные файлы.
const DATA_DIR = path.join(process.env.APPDATA || app.getPath('home'), '.rmyatolauncher');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const PROFILES_FILE = path.join(DATA_DIR, 'profiles.json');

const UA = { 'User-Agent': 'RmyatoLauncher/2.0' };
const MODRINTH = 'https://api.modrinth.com/v2';
const MOD_LOADERS = ['fabric', 'forge', 'neoforge', 'quilt'];
const ELY_AUTH = 'https://authserver.ely.by/auth/authenticate';
const ELY_INJECTOR_API = 'https://authserver.ely.by/api/authlib-injector';
const ELY_SKIN = 'https://skinsystem.ely.by/skins';
const DEFAULT_VERSIONS = ['1.20.1', '1.12.2', '1.16.5', '1.7.10'];

let win = null;
let splash = null;
let gameRunning = false;

// Автозапуск Windows передаёт --hidden: лаунчер стартует в трее, без окна.
const STARTED_HIDDEN = process.argv.includes('--hidden');

// Application ID из https://discord.com/developers/applications (бесплатно).
// Пока пусто, статус в Discord не показывается.
const DISCORD_CLIENT_ID = '1581573536122667040';
let rpc = null;
let rpcReady = false;

function startDiscord() {
  if (!DISCORD_CLIENT_ID) return;
  try {
    const RPC = require('discord-rpc');
    rpc = new RPC.Client({ transport: 'ipc' });
    rpc.on('ready', () => {
      rpcReady = true;
      clearPresence();
    });
    rpc.login({ clientId: DISCORD_CLIENT_ID }).catch(() => { rpc = null; });
  } catch {
    rpc = null;
  }
}

function setPresence(details, state) {
  if (!rpc || !rpcReady) return;
  rpc.setActivity({
    details,
    state,
    startTimestamp: new Date(),
    largeImageKey: 'logo',
    largeImageText: 'RmyatoLauncher',
    instance: false,
  }).catch(() => {});
}

// Вместо пустого статуса показываем, что лаунчер открыт и игрок в меню.
function clearPresence() {
  setPresence('Сидит в главном меню', 'RmyatoLauncher');
}

// ---------------------------------------------------------------- helpers

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

async function getJson(url, init = {}) {
  const r = await fetch(url, { ...init, headers: { ...UA, ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${url}`);
  return r.json();
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  if (channel === 'update:status' && splash && !splash.isDestroyed()) {
    splash.webContents.send(channel, payload);
  }
}

function encryptToken(t) {
  return safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(t).toString('base64')
    : t;
}

function decryptToken(t) {
  return safeStorage.isEncryptionAvailable()
    ? safeStorage.decryptString(Buffer.from(t, 'base64'))
    : t;
}

function offlineUuid(name) {
  const hex = crypto.createHash('md5').update('OfflinePlayer:' + name).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function profileDir(profile) {
  const dir = path.join(DATA_DIR, 'profiles', profile.folder);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------- settings / profiles

let settings;
let profiles;

function loadSettings() {
  const saved = readJson(SETTINGS_FILE, {});
  settings = {
    ram: 4,
    width: 925,
    height: 530,
    offlineName: 'RmyatoUser',
    javaPath: '',
    theme: 'newyear',
    eulaAccepted: false,
    hotkey: 'Ctrl+Alt+L',
    autostart: false,
    startSound: true,

    clientToken: crypto.randomUUID(),
    account: null,
    ...saved,
  };
  writeJson(SETTINGS_FILE, settings);
}

function saveSettings() {
  writeJson(SETTINGS_FILE, settings);
}

function loadProfiles() {
  const data = readJson(PROFILES_FILE, null);
  if (data && data.list && Object.keys(data.list).length) {
    profiles = data;
  } else {
    const def = { name: 'Стандартная 1.20.1 Fabric', version: '1.20.1', loader: 'Fabric', folder: 'Default_1_20_1' };
    profiles = { active: def.name, list: { [def.name]: def } };
  }
  if (!profiles.list[profiles.active]) {
    profiles.active = Object.keys(profiles.list)[0];
  }
  writeJson(PROFILES_FILE, profiles);
}

// ---------------------------------------------------------------- accounts

async function elyLogin(login, password) {
  const r = await fetch(ELY_AUTH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: login, password, clientToken: settings.clientToken, requestUser: true }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.errorMessage || `Ошибка входа Ely.by (${r.status})`);

  settings.account = {
    type: 'ely',
    name: data.selectedProfile.name,
    uuid: data.selectedProfile.id,
    token: encryptToken(data.accessToken),
  };
  saveSettings();
  return settings.account;
}

function buildAuth() {
  const a = settings.account;
  if (a && a.type === 'ely') {
    return {
      access_token: decryptToken(a.token),
      client_token: settings.clientToken,
      uuid: a.uuid,
      name: a.name,
      user_properties: '{}',
      meta: { type: 'mojang' },
    };
  }
  const name = settings.offlineName || 'Player';
  return {
    access_token: '0',
    client_token: '0',
    uuid: offlineUuid(name),
    name,
    user_properties: '{}',
    meta: { type: 'legacy' },
  };
}

// authlib-injector нужен, чтобы Minecraft проверял сессию через Ely.by.
async function ensureInjector() {
  const jar = path.join(DATA_DIR, 'authlib-injector.jar');
  if (fs.existsSync(jar)) return jar;

  const release = await getJson('https://api.github.com/repos/yushijinhun/authlib-injector/releases/latest');
  const asset = release.assets.find((a) => /^authlib-injector-.*\.jar$/.test(a.name));
  if (!asset) throw new Error('Не найден authlib-injector.jar');

  const r = await fetch(asset.browser_download_url, { headers: UA });
  if (!r.ok) throw new Error(`Не удалось скачать authlib-injector (${r.status})`);
  fs.writeFileSync(jar, Buffer.from(await r.arrayBuffer()));
  return jar;
}

async function getSkinDataUrl(name) {
  const local = path.join(__dirname, 'rmyatochnikskin.png');
  if (name && name.toLowerCase() === 'rmyatochnik' && fs.existsSync(local)) {
    return `data:image/png;base64,${fs.readFileSync(local).toString('base64')}`;
  }
  try {
    const r = await fetch(`${ELY_SKIN}/${encodeURIComponent(name)}.png`);
    if (!r.ok) return null;
    const b64 = Buffer.from(await r.arrayBuffer()).toString('base64');
    return `data:image/png;base64,${b64}`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- game

// Fabric: скачиваем профиль загрузчика и кладём его в versions/, дальше
// minecraft-launcher-core сам подтянет библиотеки через inheritsFrom.
async function ensureFabric(mcVersion) {
  const loaders = await getJson(`https://meta.fabricmc.net/v2/versions/loader/${mcVersion}`);
  if (!loaders.length) throw new Error(`Fabric для Minecraft ${mcVersion} не найден`);
  const loaderVersion = loaders[0].loader.version;

  const profile = await getJson(
    `https://meta.fabricmc.net/v2/versions/loader/${mcVersion}/${loaderVersion}/profile/json`
  );
  const dir = path.join(DATA_DIR, 'versions', profile.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${profile.id}.json`), JSON.stringify(profile, null, 2));
  return profile.id;
}

// Forge: берём рекомендуемую версию, скачиваем installer и ставим клиент.
// Installer создаёт versions/<id>/<id>.json, дальше запуск как у Fabric.
// Ищем установленный Forge по номеру сборки. Имена бывают разные:
// 1.20.1-forge-47.2.0, 1.7.10-Forge10.13.4.1614-1.7.10 и т.д.
function findInstalledForge(forgeVer) {
  const versionsDir = path.join(DATA_DIR, 'versions');
  if (!fs.existsSync(versionsDir)) return null;
  for (const folder of fs.readdirSync(versionsDir)) {
    const lower = folder.toLowerCase();
    if (!lower.includes('forge') || !folder.includes(forgeVer)) continue;
    if (fs.existsSync(path.join(versionsDir, folder, `${folder}.json`))) return folder;
  }
  return null;
}

async function ensureForge(mcVersion, javaExe) {
  let forgeVer = null;

  // 1. Рекомендуемая или последняя версия из promotions.
  try {
    const promos = await getJson('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
    forgeVer = promos[`${mcVersion}-recommended`] || promos[`${mcVersion}-latest`] || null;
  } catch {
    // promotions недоступен, пробуем Maven ниже
  }

  // 2. Запасной вариант: все сборки Forge из maven-metadata.xml.
  if (!forgeVer) {
    const r = await fetch('https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml', { headers: UA });
    if (r.ok) {
      const xml = await r.text();
      const prefix = `${mcVersion}-`;
      const builds = [...xml.matchAll(/<version>([^<]+)<\/version>/g)]
        .map((m) => m[1])
        .filter((v) => v.startsWith(prefix));
      if (builds.length) forgeVer = builds[builds.length - 1].slice(prefix.length);
    }
  }

  if (!forgeVer) throw new Error(`Forge для Minecraft ${mcVersion} не найден`);
  send('game:log', `[FORGE] Выбрана версия ${mcVersion}-${forgeVer}`);

  const full = `${mcVersion}-${forgeVer}`;
  const existing = findInstalledForge(forgeVer);
  if (existing) return existing;

  const installerUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${full}/forge-${full}-installer.jar`;
  const r = await fetch(installerUrl, { headers: UA });
  if (!r.ok) throw new Error(`Не удалось скачать Forge installer (${r.status})`);
  const installerPath = path.join(DATA_DIR, `forge-${full}-installer.jar`);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(installerPath, Buffer.from(await r.arrayBuffer()));

  // Installer требует launcher_profiles.json в папке установки.
  const lp = path.join(DATA_DIR, 'launcher_profiles.json');
  if (!fs.existsSync(lp)) writeJson(lp, { profiles: {} });

  send('game:log', `[FORGE] Установка ${full}...`);
  await new Promise((resolve, reject) => {
    const proc = spawn(javaExe, ['-jar', installerPath, '--installClient', DATA_DIR], { cwd: DATA_DIR });
    const onData = (d) => String(d).split('\n').filter(Boolean).forEach((l) => send('game:log', `[FORGE] ${l}`));
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (e) => reject(new Error(`Не найдена Java: ${e.message}`)));
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Forge installer завершился с кодом ${code}`))));
  });

  const installed = findInstalledForge(forgeVer);
  if (!installed) {
    throw new Error('Forge installer завершился, но версия не появилась в versions/. Смотрите логи [FORGE].');
  }
  send('game:log', `[FORGE] Установлено: ${installed}`);
  return installed;
}

// ---------------------------------------------------------------- Java

const JAVA_ROOT = path.join(DATA_DIR, 'java');

function javaBinName() {
  return process.platform === 'win32' ? 'java.exe' : 'java';
}

// Ищем java внутри папки (JDK из архива имеет вложенную папку jdk-25.x.x).
function findJavaExe(dir) {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findJavaExe(full);
      if (found) return found;
    } else if (entry.name.toLowerCase() === javaBinName() && full.split(path.sep).includes('bin')) {
      return full;
    }
  }
  return null;
}

// Нужная версия Java берётся из поля javaVersion.majorVersion в json версии Minecraft.
async function getRequiredJavaMajor(mcVersion) {
  const manifest = await getJson('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
  const entry = manifest.versions.find((v) => v.id === mcVersion);
  if (!entry) return 21;
  const json = await getJson(entry.url);
  // У старых версий поля нет: тогда им нужна Java 8.
  return json.javaVersion?.majorVersion || 8;
}

async function ensureJava(major) {
  const dir = path.join(JAVA_ROOT, String(major));
  const existing = findJavaExe(dir);
  if (existing) return existing;

  if (process.platform !== 'win32') {
    throw new Error('Автоскачивание Java пока работает только в Windows. Укажите путь к Java в настройках.');
  }

  // Adoptium отдаёт последний GA-релиз нужной версии JDK.
  const url = `https://api.adoptium.net/v3/binary/latest/${major}/ga/windows/x64/jdk/hotspot/normal/eclipse`;
  send('game:log', `[JAVA] Нужна Java ${major}, скачивание...`);
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`Не удалось скачать Java ${major} (${r.status})`);

  fs.mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, `jdk-${major}.zip`);
  fs.writeFileSync(archive, Buffer.from(await r.arrayBuffer()));
  new AdmZip(archive).extractAllTo(dir, true);
  fs.rmSync(archive, { force: true });

  const exe = findJavaExe(dir);
  if (!exe) throw new Error(`Java ${major} скачана, но java.exe не найден`);
  send('game:log', `[JAVA] Java ${major} готова: ${exe}`);
  return exe;
}

// Если путь задан в настройках, используем его (можно указать и папку JDK, и сам java.exe).
// Если нет, определяем нужную версию и скачиваем её.
async function resolveJava(mcVersion) {
  if (settings.javaPath) {
    let p = settings.javaPath.trim();
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      p = path.join(p, 'bin', javaBinName());
    }
    if (!fs.existsSync(p)) throw new Error(`Java не найдена по пути: ${p}`);
    return p;
  }
  const major = await getRequiredJavaMajor(mcVersion);
  return ensureJava(major);
}

async function play(profileId) {
  if (gameRunning) throw new Error('Игра уже запущена');
  const profile = profiles.list[profileId];
  if (!profile) throw new Error('Сборка не найдена');
  const javaExe = await resolveJava(profile.version);
  send('game:log', `[JAVA] Используется: ${javaExe}`);

  let custom = null;
  if (profile.loader === 'Fabric') custom = await ensureFabric(profile.version);
  if (profile.loader === 'Forge') custom = await ensureForge(profile.version, javaExe);
  const auth = buildAuth();
  prepareOptions(profileDir(profile));

  const customArgs = [];
  if (settings.account && settings.account.type === 'ely') {
    const jar = await ensureInjector();
    customArgs.push(`-javaagent:${jar}=${ELY_INJECTOR_API}`);
  }

  const startedAt = Date.now();
  const launcher = new Client();
  launcher.on('data', (line) => send('game:log', String(line).trimEnd()));
  launcher.on('progress', (p) => send('game:progress', p));
  launcher.on('error', (e) => send('game:log', `[ERROR] ${e?.message || e}`));
  launcher.on('close', (code) => {
    gameRunning = false;
    const p = profiles.list[profileId];
    if (p) {
      p.playtime = (p.playtime || 0) + (Date.now() - startedAt);
      writeJson(PROFILES_FILE, profiles);
    }
    clearPresence();
    send('game:exit', code);
  });

  const opts = {
    authorization: auth,
    root: DATA_DIR,
    version: { number: profile.version, type: 'release', ...(custom ? { custom } : {}) },
    memory: { max: `${settings.ram}G`, min: '2G' },
    window: { width: settings.width, height: settings.height },
    overrides: { gameDirectory: profileDir(profile) },
    customArgs,
    javaPath: javaExe,
  };

  gameRunning = true;
  setPresence(`Играет в Minecraft ${profile.version}`, profile.name);
  send('game:log', `[LAUNCHER] Запуск ${profile.name}...`);
  const proc = await launcher.launch(opts);
  if (!proc) {
    gameRunning = false;
    throw new Error('Не удалось запустить игру (см. логи)');
  }
}

// ---------------------------------------------------------------- mods

// Тип контента -> тип проекта на Modrinth и папка в сборке.
const CONTENT = {
  mod: { project: 'mod', folder: 'mods', ext: /\.jar$/ },
  resourcepack: { project: 'resourcepack', folder: 'resourcepacks', ext: /\.zip$/ },
  shader: { project: 'shader', folder: 'shaderpacks', ext: /\.zip$/ },
};

async function searchMods({ query, mc, loader, offset, type = 'mod' }) {
  const facets = [[`project_type:${CONTENT[type].project}`]];
  if (mc) facets.push([`versions:${mc}`]);
  if (type === 'mod' && MOD_LOADERS.includes(loader.toLowerCase())) {
    facets.push([`categories:${loader.toLowerCase()}`]);
  }

  const url = new URL(`${MODRINTH}/search`);
  url.searchParams.set('query', query || '');
  url.searchParams.set('facets', JSON.stringify(facets));
  url.searchParams.set('limit', '20');
  url.searchParams.set('offset', String(offset || 0));

  const data = await getJson(url.toString());
  return data.hits;
}

async function downloadMod({ projectId, mc, loader, profileId, type = 'mod' }) {
  const profile = profiles.list[profileId];
  const l = loader.toLowerCase();
  if (type === 'mod' && l === 'vanilla') {
    throw new Error('Для Vanilla моды не поддерживаются. Выберите Forge или Fabric.');
  }

  const params = new URLSearchParams({ game_versions: JSON.stringify([mc]) });
  if (type === 'mod') params.set('loaders', JSON.stringify([l]));
  const versions = await getJson(`${MODRINTH}/project/${projectId}/version?${params}`);
  if (!versions.length) throw new Error(`Мод недоступен для Minecraft ${mc} (${l})`);

  const files = versions[0].files || [];
  if (!files.length) throw new Error('Подходящий .jar не найден');
  const target = files.find((f) => f.primary) || files[0];

  const modsDir = path.join(profileDir(profile), CONTENT[type].folder);
  fs.mkdirSync(modsDir, { recursive: true });
  const fileName = path.basename(target.filename);
  const dest = path.join(modsDir, fileName);
  const tmp = dest + '.part';

  const r = await fetch(target.url, { headers: UA });
  if (!r.ok) throw new Error(`Ошибка скачивания (${r.status})`);
  fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
  fs.renameSync(tmp, dest);
  return `Мод ${fileName} установлен`;
}

function listMods(profileId, type = 'mod') {
  const dir = path.join(profileDir(profiles.list[profileId]), CONTENT[type].folder);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => CONTENT[type].ext.test(f)).sort();
}

// Карта из .zip: если внутри один корень с level.dat, распаковываем прямо в saves/.
async function importMap(profileId) {
  const res = await dialog.showOpenDialog(win, {
    title: 'Выберите карту (.zip)',
    filters: [{ name: 'Карта Minecraft', extensions: ['zip'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;

  const savesDir = path.join(profileDir(profiles.list[profileId]), 'saves');
  fs.mkdirSync(savesDir, { recursive: true });

  const zip = new AdmZip(res.filePaths[0]);
  const entries = zip.getEntries();
  const roots = new Set(entries.map((e) => e.entryName.split('/')[0]));
  const hasLevel = entries.some((e) => e.entryName.endsWith('level.dat'));
  const name = path.basename(res.filePaths[0], '.zip');

  const target = roots.size === 1 && hasLevel ? savesDir : path.join(savesDir, name);
  zip.extractAllTo(target, true);
  return name;
}

// ---------------------------------------------------------------- иконка и экспорт сборки

const IMAGE_EXT = /\.(png|jpe?g|webp|ico)$/i;

async function setProfileIcon(profileId) {
  const res = await dialog.showOpenDialog(win, {
    title: 'Иконка сборки',
    filters: [{ name: 'Изображения', extensions: ['png', 'jpg', 'jpeg', 'webp', 'ico'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return false;

  const dir = profileDir(profiles.list[profileId]);
  // Удаляем старую иконку, чтобы осталась только одна.
  for (const f of fs.readdirSync(dir)) {
    if (/^icon\.(png|jpe?g|webp|ico)$/i.test(f)) fs.rmSync(path.join(dir, f), { force: true });
  }
  const ext = path.extname(res.filePaths[0]).toLowerCase();
  fs.copyFileSync(res.filePaths[0], path.join(dir, `icon${ext}`));
  return true;
}

function getProfileIcon(profileId) {
  const dir = profileDir(profiles.list[profileId]);
  const custom = fs.readdirSync(dir).find((f) => /^icon\.(png|jpe?g|webp|ico)$/i.test(f));
  // Если своей иконки нет, берём rmyatolauncher.png из папки лаунчера.
  const file = custom ? path.join(dir, custom) : path.join(__dirname, 'rmyatolauncher.png');
  if (!fs.existsSync(file)) return null;
  const ext = path.extname(file).slice(1).toLowerCase();
  const mime = ext === 'ico' ? 'image/x-icon' : ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
  const b64 = fs.readFileSync(file).toString('base64');
  return `data:${mime};base64,${b64}`;
}

async function exportProfile(profileId) {
  const p = profiles.list[profileId];
  const res = await dialog.showSaveDialog(win, {
    title: 'Экспорт сборки',
    defaultPath: `${p.folder}.zip`,
    filters: [{ name: 'Сборка', extensions: ['zip'] }],
  });
  if (res.canceled || !res.filePath) return null;

  const zip = new AdmZip();
  zip.addLocalFolder(profileDir(p));
  // Манифест нужен, чтобы при импорте восстановить имя, версию и загрузчик.
  zip.addFile('rmyato-profile.json', Buffer.from(
    JSON.stringify({ name: p.name, version: p.version, loader: p.loader }, null, 2),
    'utf8'
  ));
  zip.writeZip(res.filePath);
  return res.filePath;
}

async function importProfile() {
  const res = await dialog.showOpenDialog(win, {
    title: 'Импорт сборки',
    filters: [{ name: 'Сборка', extensions: ['zip'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;

  const zip = new AdmZip(res.filePaths[0]);
  const manifestEntry = zip.getEntry('rmyato-profile.json');
  const meta = manifestEntry ? JSON.parse(manifestEntry.getData().toString('utf8')) : {};

  const base = meta.name || path.basename(res.filePaths[0], '.zip');
  let name = base;
  for (let i = 2; profiles.list[name]; i++) name = `${base} (${i})`;

  const usedFolders = new Set(Object.values(profiles.list).map((x) => x.folder));
  const baseFolder = name.replace(/[^\w-]/g, '_').replace(/^_+|_+$/g, '') || 'Build';
  let folder = baseFolder;
  for (let i = 2; usedFolders.has(folder); i++) folder = `${baseFolder}_${i}`;

  const profile = { name, version: meta.version || '1.20.1', loader: meta.loader || 'Vanilla', folder };
  const dir = profileDir(profile);
  zip.extractAllTo(dir, true);
  fs.rmSync(path.join(dir, 'rmyato-profile.json'), { force: true });

  profiles.list[name] = profile;
  profiles.active = name;
  writeJson(PROFILES_FILE, profiles);
  return profiles;
}

// ---------------------------------------------------------------- IPC

function registerIpc() {
  ipcMain.handle('settings:get', () => settings);
  ipcMain.handle('settings:set', (_, patch) => {
    Object.assign(settings, patch);
    saveSettings();
    registerHotkey();
    applyAutostart();
    return settings;
  });

  ipcMain.handle('profiles:get', () => profiles);
  ipcMain.handle('profiles:set', (_, data) => {
    profiles = data;
    writeJson(PROFILES_FILE, profiles);
    return profiles;
  });

  ipcMain.handle('meta:versions', async () => {
    try {
      const m = await getJson('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
      return m.versions.filter((v) => v.type === 'release').map((v) => v.id);
    } catch {
      return DEFAULT_VERSIONS;
    }
  });

  ipcMain.handle('account:ely', async (_, login, password) => elyLogin(login, password));
  ipcMain.handle('account:logout', () => {
    settings.account = null;
    saveSettings();
    return null;
  });

  ipcMain.handle('game:play', (_, profileId) => play(profileId));

  ipcMain.handle('skin:get', (_, name) => getSkinDataUrl(name));

  ipcMain.handle('mods:search', (_, args) => searchMods(args));
  ipcMain.handle('mods:download', (_, args) => downloadMod(args));
  ipcMain.handle('mods:list', (_, profileId, type) => listMods(profileId, type));
  ipcMain.handle('mods:delete', (_, profileId, file, type = 'mod') => {
    const p = path.join(profileDir(profiles.list[profileId]), CONTENT[type].folder, path.basename(file));
    fs.rmSync(p, { force: true });
    return true;
  });

  ipcMain.handle('maps:import', (_, profileId) => importMap(profileId));
  ipcMain.handle('app:info', () => ({ startedHidden: STARTED_HIDDEN, version: app.getVersion() }));
  ipcMain.handle('update:install', () => {
    app.isQuitting = true;
    autoUpdater.quitAndInstall();
  });
  ipcMain.handle('profile:setIcon', (_, id) => setProfileIcon(id));
  ipcMain.handle('profile:getIcon', (_, id) => getProfileIcon(id));
  ipcMain.handle('profile:export', (_, id) => exportProfile(id));
  ipcMain.handle('profile:import', () => importProfile());

  ipcMain.handle('shell:openFolder', (_, profileId) => {
    shell.openPath(profileDir(profiles.list[profileId]));
  });

  ipcMain.handle('win:min', (e) => BrowserWindow.fromWebContents(e.sender).minimize());
  ipcMain.handle('win:close', (e) => BrowserWindow.fromWebContents(e.sender).close());
}

// ---------------------------------------------------------------- app

function createWindow() {
  win = new BrowserWindow({
    width: 1000,
    height: 600,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    backgroundColor: '#00000000',
    icon: path.join(__dirname, 'rmyatolauncher.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.loadFile('index.html');

  win.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });
}

// Одна копия лаунчера: два процесса не могут делить один и тот же кеш.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

// Дисковый кеш GPU не нужен для работы, а на Windows чаще всего даёт "Access denied".
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

app.on('second-instance', () => {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

// ---------------------------------------------------------------- автообновление

function setupAutoUpdate() {
  // В режиме разработки (npm start) обновления не проверяем.
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => send('update:status', { state: 'checking' }));
  autoUpdater.on('update-available', (info) => send('update:status', { state: 'available', version: info.version }));
  autoUpdater.on('update-not-available', () => send('update:status', { state: 'none' }));
  autoUpdater.on('download-progress', (p) => send('update:status', { state: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (info) => send('update:status', { state: 'ready', version: info.version }));
  autoUpdater.on('error', (e) => send('update:status', { state: 'error', message: e.message }));

  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, 60 * 60 * 1000);
}

// ---------------------------------------------------------------- автозапуск

function applyAutostart() {
  // В режиме разработки не трогаем: Windows запомнил бы путь к electron.exe.
  if (!app.isPackaged) return;
  app.setLoginItemSettings({
    openAtLogin: !!settings.autostart,
    args: ['--hidden'],
  });
}

// ---------------------------------------------------------------- стартовая заставка

const SPLASH_MIN_MS = 5000;
const UPDATE_CHECK_TIMEOUT_MS = 60000;

function createSplash() {
  splash = new BrowserWindow({
    width: 480,
    height: 300,
    frame: false,
    resizable: false,
    center: true,
    backgroundColor: '#0e0e10',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  splash.loadFile('splash.html');
  splash.on('closed', () => { splash = null; });
}

// Ждём итог проверки обновлений: нет обновлений, обновление скачано, ошибка или таймаут.
function waitForUpdateResult() {
  return new Promise((resolve) => {
    const finish = (result) => {
      autoUpdater.off('update-not-available', onNone);
      autoUpdater.off('update-downloaded', onReady);
      autoUpdater.off('error', onError);
      clearTimeout(timer);
      resolve(result);
    };
    const onNone = () => finish('none');
    const onReady = () => finish('ready');
    const onError = () => finish('error');
    const timer = setTimeout(() => finish('timeout'), UPDATE_CHECK_TIMEOUT_MS);

    autoUpdater.on('update-not-available', onNone);
    autoUpdater.on('update-downloaded', onReady);
    autoUpdater.on('error', onError);
  });
}

function finishStartup() {
  if (splash && !splash.isDestroyed()) splash.close();
  splash = null;
  if (!STARTED_HIDDEN) showWindow();
}

async function startup() {
  // При автозапуске заставку не показываем, лаунчер должен сидеть в трее.
  const withSplash = !STARTED_HIDDEN;
  if (withSplash) createSplash();
  const started = Date.now();

  // Заставка держится минимум SPLASH_MIN_MS, даже если обновлений нет или они уже скачаны.
  const waitMinimum = () => new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, SPLASH_MIN_MS - (Date.now() - started)));
  });

  let result = 'none';
  if (app.isPackaged) {
    result = await waitForUpdateResult();
  }
  if (withSplash) await waitMinimum();

  if (result === 'ready') {
    // Обновление уже скачано: ставим его после заставки.
    app.isQuitting = true;
    autoUpdater.quitAndInstall();
    return;
  }

  if (withSplash) finishStartup();
}

// ---------------------------------------------------------------- настройки Minecraft

const SPLASH_PACK = 'RmyatoSplash.zip';
const SPLASH_ENTRY = `file/${SPLASH_PACK}`;

// Перед запуском: убираем старую заставку-пак (если была) и ставим русский язык по умолчанию.
function prepareOptions(profileDirPath) {
  const optionsFile = path.join(profileDirPath, 'options.txt');
  fs.rmSync(path.join(profileDirPath, 'resourcepacks', SPLASH_PACK), { force: true });

  const lines = fs.existsSync(optionsFile) ? fs.readFileSync(optionsFile, 'utf8').split(/\r?\n/) : [];

  const rpIdx = lines.findIndex((l) => l.startsWith('resourcePacks:'));
  if (rpIdx >= 0) {
    try {
      const packs = JSON.parse(lines[rpIdx].slice('resourcePacks:'.length));
      if (Array.isArray(packs)) {
        lines[rpIdx] = `resourcePacks:${JSON.stringify(packs.filter((p) => p !== SPLASH_ENTRY))}`;
      }
    } catch {
      // Битая строка: оставляем как есть
    }
  }

  if (!lines.some((l) => l.startsWith('lang:'))) lines.push('lang:ru_ru');

  fs.writeFileSync(optionsFile, lines.join('\n'), 'utf8');
}

// ---------------------------------------------------------------- фон, трей, горячая клавиша

let tray = null;

function showWindow() {
  if (!win || win.isDestroyed()) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Берём .ico, если его нет или он не читается, пробуем .png. Если нет ни того, ни другого, возвращаем null.
function loadTrayIcon() {
  for (const name of ['rmyatolauncher.ico', 'rmyatolauncher.png']) {
    const img = nativeImage.createFromPath(path.join(__dirname, name));
    if (!img.isEmpty()) return img;
  }
  return null;
}

function setupTray() {
  try {
    const icon = loadTrayIcon();
    if (!icon) {
      console.error('[TRAY] Не найден rmyatolauncher.ico или rmyatolauncher.png в папке лаунчера. Значок в трее не создан.');
      return;
    }
    tray = new Tray(icon);
    tray.setToolTip('RmyatoLauncher');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть', click: showWindow },
      { type: 'separator' },
      { label: 'Выход', click: () => { app.isQuitting = true; app.quit(); } },
    ]));
    tray.on('double-click', showWindow);
  } catch (e) {
    console.error(`[TRAY] ${e.message}`);
  }
}

function registerHotkey() {
  globalShortcut.unregisterAll();
  const ok = globalShortcut.register(settings.hotkey, () => {
    if (win && win.isVisible() && win.isFocused()) win.hide();
    else showWindow();
  });
  if (!ok) send('game:log', `[HOTKEY] Не удалось назначить ${settings.hotkey} (занята другой программой)`);
}

app.whenReady().then(() => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  loadSettings();
  loadProfiles();
  registerIpc();
  createWindow();
  startDiscord();
  setupTray();
  registerHotkey();
  setupAutoUpdate();
  applyAutostart();
  startup();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});