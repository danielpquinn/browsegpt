chrome.action.onClicked.addListener((tab) => {
  chrome.windows.create({
    url: chrome.runtime.getURL(`index.html?tabId=${tab.id}`),
    width: 440,
    height: 720,
    type: "popup",
  });
});
