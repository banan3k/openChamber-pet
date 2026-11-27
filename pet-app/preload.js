const { contextBridge, ipcRenderer } = require("electron")

contextBridge.exposeInMainWorld("petWindow", {
  resize: (width, height, petWidth, petHeight) => ipcRenderer.send("pet:resize", { width, height, petWidth, petHeight }),
  onSize: (callback) => {
    ipcRenderer.on("pet:size", (_event, size) => callback(size))
  },
  onBubbleSide: (callback) => {
    ipcRenderer.on("pet:bubble-side", (_event, side) => callback(side))
    ipcRenderer.send("pet:layout-ready")
  },
})
