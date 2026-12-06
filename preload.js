"use strict";
const { contextBridge, ipcRenderer } = require("electron");
const call = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
const on = (ch) => (fn) => ipcRenderer.on(ch, (_e, d) => fn(d));
contextBridge.exposeInMainWorld("jds", {
  state: call("state"), signIn: call("sign-in"), signInWithKey: call("sign-in-key"), cancelSignIn: call("cancel-sign-in"),
  signOut: call("sign-out"), options: call("options"), account: call("account"), quote: call("quote"),
  createOrder: call("create-order"), sync: call("sync"), buy: call("buy"), openFolder: call("open-folder"),
  chooseFolder: call("choose-folder"), pickPlan: call("pick-plan"), openWeb: call("open-web"),
  onOrders: on("orders"), onProgress: on("download-progress"), onSignInCode: on("sign-in-code"), onSignedOut: on("signed-out"),
});
