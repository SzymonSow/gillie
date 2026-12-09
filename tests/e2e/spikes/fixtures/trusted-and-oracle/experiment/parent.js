/* global ExtensionAPI, ExtensionUtils, Services, ChromeUtils, Ci */
const ACTOR = 'FfaSpike';
const SUBST = 'ffa-spike';

this.ffaSpike = class extends ExtensionAPI {
  getAPI(context) {
    const { extension } = context;
    if (!this.registered) {
      Services.io.getProtocolHandler('resource').QueryInterface(Ci.nsIResProtocolHandler).setSubstitution(SUBST, extension.rootURI);
      ChromeUtils.registerWindowActor(ACTOR, {
        child: { esModuleURI: `resource://${SUBST}/child.sys.mjs` },
        allFrames: true,
        // Gecko 161 refuses web/file content processes for actors without this flag (dom.jsipc.check_safeForUntrustedWebProcess)
        safeForUntrustedWebProcess: true,
        remoteTypes: ['web', 'webIsolated', 'file'],
        matches: ['http://*/*', 'https://*/*', 'file:///*'],
      });
      this.registered = true;
    }
    const run = async (tabId, frameId, name, data) => {
      const top = extension.tabManager.get(tabId).nativeTab.linkedBrowser.browsingContext;
      const bc = frameId === 0 ? top : top.getAllBrowsingContextsInSubtree().find((b) => b.id === frameId);
      if (!bc) throw new ExtensionUtils.ExtensionError(`frame ${frameId} not in tab ${tabId}`);
      const wgp = bc.currentWindowGlobal;
      const info = { osPid: wgp.osPid, topOsPid: top.currentWindowGlobal.osPid, remoteType: wgp.domProcess?.remoteType, url: wgp.documentURI.spec };
      try {
        return { ...info, ...(await wgp.getActor(ACTOR).sendQuery(name, data)) };
      } catch (e) {
        throw new ExtensionUtils.ExtensionError(`actor ${name} failed: ${e}`);
      }
    };
    return {
      ffaSpike: {
        mouse: (tabId, frameId, type, x, y) => run(tabId, frameId, 'mouse', { type, x, y }),
        text: (tabId, frameId, text) => run(tabId, frameId, 'text', { text }),
      },
    };
  }

  onShutdown(isAppShutdown) {
    if (isAppShutdown || !this.registered) return;
    ChromeUtils.unregisterWindowActor(ACTOR);
    Services.io.getProtocolHandler('resource').QueryInterface(Ci.nsIResProtocolHandler).setSubstitution(SUBST, null);
  }
};
