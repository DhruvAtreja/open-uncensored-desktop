// The only bridge between the page and the system: no Node in the renderer.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("ou", {
  platform: process.platform, // "darwin" or "win32": the page lays out the title bar to match
  getKey: () => ipcRenderer.invoke("key:get"),
  setKey: (key) => ipcRenderer.invoke("key:set", key),
  copyKey: () => ipcRenderer.invoke("key:copy"),
  redeemPromo: (code) => ipcRenderer.invoke("promo:redeem", code),
  previousKey: () => ipcRenderer.invoke("key:previous"),
  swapKey: () => ipcRenderer.invoke("key:swap"),
  getTheme: () => ipcRenderer.invoke("theme:get"),
  setTheme: (theme) => ipcRenderer.invoke("theme:set", theme), // "system" | "light" | "dark"
  listSkills: () => ipcRenderer.invoke("skills:list"),
  importSkill: () => ipcRenderer.invoke("skills:import"),
  createSkill: (form) => ipcRenderer.invoke("skills:create", form),
  removeSkill: (slug) => ipcRenderer.invoke("skills:remove", slug),
  showSkills: () => ipcRenderer.invoke("skills:show"),
  listPlugins: () => ipcRenderer.invoke("plugins:list"),
  savePlugin: (form) => ipcRenderer.invoke("plugins:save", form),
  removePlugin: (name) => ipcRenderer.invoke("plugins:remove", name),
  enablePlugin: (name, on) => ipcRenderer.invoke("plugins:enable", name, on),
  getModelsCache: () => ipcRenderer.invoke("models:cache:get"),
  setModelsCache: (list) => ipcRenderer.invoke("models:cache:set", list),
  getBalanceCache: () => ipcRenderer.invoke("balance:cache:get"),
  setBalanceCache: (b) => ipcRenderer.invoke("balance:cache:set", b),
  getConversations: () => ipcRenderer.invoke("conversations:get"),
  setConversations: (list) => ipcRenderer.invoke("conversations:set", list),
  pickFolder: () => ipcRenderer.invoke("folder:pick"),
  pickFiles: () => ipcRenderer.invoke("files:pick"),
  defaultFolder: () => ipcRenderer.invoke("folder:default"),
  openUrl: (url) => ipcRenderer.invoke("open:url", url),
  readImage: (file) => ipcRenderer.invoke("image:read", file),
  openImage: (file) => ipcRenderer.invoke("image:open", file),
  readVideo: (file) => ipcRenderer.invoke("video:read", file),
  openVideo: (file) => ipcRenderer.invoke("video:open", file),
  pasteImage: (bytes, type) => ipcRenderer.invoke("image:paste", { bytes, type }),
  saveFile: (bytes, name) => ipcRenderer.invoke("file:save", { bytes, name }),
  // The path to attach for a file on disk: a plain-named copy when its own path has characters the model
  // would type back differently (U+202F in macOS screenshot names), else the path itself.
  plainPath: (file) => ipcRenderer.invoke("file:plain", file),
  showFile: (file) => ipcRenderer.invoke("file:show", file),
  // Where a dropped or pasted file lives on disk ("" for one with no file behind it, such as an
  // image dragged out of a web page).
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },
  request: (opts) => ipcRenderer.invoke("net:request", opts),
  startChat: (opts) => ipcRenderer.invoke("chat:start", opts),
  stopChat: (streamId) => ipcRenderer.invoke("chat:stop", streamId),
  onChatEvent: (fn) => {
    const listener = (_e, payload) => fn(payload);
    ipcRenderer.on("chat:event", listener);
    return () => ipcRenderer.removeListener("chat:event", listener);
  },
  getUpdate: () => ipcRenderer.invoke("update:get"),
  checkForUpdate: () => ipcRenderer.invoke("update:check"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  onUpdate: (fn) => {
    const listener = (_e, state) => fn(state);
    ipcRenderer.on("update:state", listener);
    return () => ipcRenderer.removeListener("update:state", listener);
  },
  copyText: (text) => ipcRenderer.invoke("text:copy", text),
  shareApp: (how) => ipcRenderer.invoke("share:app", how),
  logShare: (what) => ipcRenderer.invoke("share:log", what),
  startAgent: (opts) => ipcRenderer.invoke("agent:start", opts),
  stopAgent: (runId) => ipcRenderer.invoke("agent:stop", runId),
  onAgentEvent: (fn) => {
    const listener = (_e, payload) => fn(payload);
    ipcRenderer.on("agent:event", listener);
    return () => ipcRenderer.removeListener("agent:event", listener);
  },
});
