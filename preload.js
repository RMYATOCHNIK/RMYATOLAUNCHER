const { contextBridge, ipcRenderer } = require('electron');

// Разрешённые каналы. Всё, чего нет в списке, блокируется.
const INVOKE_CHANNELS = new Set([
  'settings:get', 'settings:set',
  'profiles:get', 'profiles:set',
  'meta:versions',
  'account:ely', 'account:logout',
  'game:play',
  'skin:get',
  'mods:search', 'mods:download', 'mods:list', 'mods:delete',
  'maps:import',
  'profile:setIcon', 'profile:getIcon', 'profile:export', 'profile:import',
  'shell:openFolder',
  'win:min', 'win:close',
  'update:install',
  'app:info',
]);

const EVENT_CHANNELS = new Set(['game:log', 'game:progress', 'game:exit', 'update:status']);

contextBridge.exposeInMainWorld('rmyato', {
  invoke(channel, ...args) {
    if (!INVOKE_CHANNELS.has(channel)) {
      return Promise.reject(new Error(`Канал запрещён: ${channel}`));
    }
    return ipcRenderer.invoke(channel, ...args);
  },
  on(channel, callback) {
    if (!EVENT_CHANNELS.has(channel)) return;
    ipcRenderer.on(channel, (_, ...args) => callback(...args));
  },
});