const { app, BrowserWindow, ipcMain, shell, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const AdmZip = require('adm-zip');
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
let gameRunning = false;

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
async function ensureForge(mcVersion, javaExe) {
  const promos = await getJson('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
  const forgeVer = promos[`${mcVersion}-recommended`] || promos[`${mcVersion}-latest`];
  if (!forgeVer) throw new Error(`Forge для Minecraft ${mcVersion} не найден`);

  const full = `${mcVersion}-${forgeVer}`;
  const versionId = `${mcVersion}-forge-${forgeVer}`;
  const versionFile = path.join(DATA_DIR, 'versions', versionId, `${versionId}.json`);
  if (fs.existsSync(versionFile)) return versionId;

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

  if (!fs.existsSync(versionFile)) throw new Error('Forge установлен, но version json не найден');
  return versionId;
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

  const customArgs = [];
  if (settings.account && settings.account.type === 'ely') {
    const jar = await ensureInjector();
    customArgs.push(`-javaagent:${jar}=${ELY_INJECTOR_API}`);
  }

  const launcher = new Client();
  launcher.on('data', (line) => send('game:log', String(line).trimEnd()));
  launcher.on('progress', (p) => send('game:progress', p));
  launcher.on('error', (e) => send('game:log', `[ERROR] ${e?.message || e}`));
  launcher.on('close', (code) => {
    gameRunning = false;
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
  send('game:log', `[LAUNCHER] Запуск ${profile.name}...`);
  const proc = await launcher.launch(opts);
  if (!proc) {
    gameRunning = false;
    throw new Error('Не удалось запустить игру (см. логи)');
  }
}

// ---------------------------------------------------------------- mods

async function searchMods({ query, mc, loader, offset }) {
  const facets = [['project_type:mod']];
  if (mc) facets.push([`versions:${mc}`]);
  if (MOD_LOADERS.includes(loader.toLowerCase())) facets.push([`categories:${loader.toLowerCase()}`]);

  const url = new URL(`${MODRINTH}/search`);
  url.searchParams.set('query', query || '');
  url.searchParams.set('facets', JSON.stringify(facets));
  url.searchParams.set('limit', '20');
  url.searchParams.set('offset', String(offset || 0));

  const data = await getJson(url.toString());
  return data.hits;
}

async function downloadMod({ projectId, mc, loader, profileId }) {
  const profile = profiles.list[profileId];
  const l = loader.toLowerCase();
  if (l === 'vanilla') throw new Error('Для Vanilla моды не поддерживаются. Выберите Forge или Fabric.');

  const params = new URLSearchParams({
    game_versions: JSON.stringify([mc]),
    loaders: JSON.stringify([l]),
  });
  const versions = await getJson(`${MODRINTH}/project/${projectId}/version?${params}`);
  if (!versions.length) throw new Error(`Мод недоступен для Minecraft ${mc} (${l})`);

  const files = versions[0].files || [];
  if (!files.length) throw new Error('Подходящий .jar не найден');
  const target = files.find((f) => f.primary) || files[0];

  const modsDir = path.join(profileDir(profile), 'mods');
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

function listMods(profileId) {
  const dir = path.join(profileDir(profiles.list[profileId]), 'mods');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.jar')).sort();
}

// ---------------------------------------------------------------- IPC

function registerIpc() {
  ipcMain.handle('settings:get', () => settings);
  ipcMain.handle('settings:set', (_, patch) => {
    Object.assign(settings, patch);
    saveSettings();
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
  ipcMain.handle('mods:list', (_, profileId) => listMods(profileId));
  ipcMain.handle('mods:delete', (_, profileId, file) => {
    const p = path.join(profileDir(profiles.list[profileId]), 'mods', path.basename(file));
    fs.rmSync(p, { force: true });
    return true;
  });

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
    frame: false,
    transparent: true,
    resizable: false,
    backgroundColor: '#00000000',
    icon: path.join(__dirname, 'rmyatolauncher.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile('index.html');
}

app.whenReady().then(() => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  loadSettings();
  loadProfiles();
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});