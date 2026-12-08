/**
 * Co-Browser Extension - Background Script
 *
 * Main entry point that wires together all background components:
 * - WebSocketManager: Connection to the Co-Browser service
 * - SessionManager: Session and control mode tracking
 * - MessageRouter: Message routing and handoff handling
 */

// Configuration
const CONFIG = {
  serviceUrl: 'ws://localhost:8677',
  reconnectOnStartup: true
};

// Global instances
let wsManager = null;
let sessionManager = null;
let messageRouter = null;
let currentSessionId = null;

// Tab claim state: Map<tab_id (number), agent_id (string)>
const _tabClaims = new Map();

const tabRequests = new Map();
const observedRequests = { urls: ['<all_urls>'], types: ['main_frame', 'sub_frame', 'xmlhttprequest'] };

function startObservedRequest({ tabId, requestId, type }) {
  if (tabId < 0) return;
  let activity = tabRequests.get(tabId);
  if (!activity) {
    activity = { inFlight: new Map(), lastFinished: -Infinity };
    tabRequests.set(tabId, activity);
  }
  // A redirect repeats the start event with the same request ID.
  if (activity.inFlight.has(requestId)) return;
  if (type === 'main_frame') activity.inFlight.clear();
  activity.inFlight.set(requestId, performance.now());
}

function finishObservedRequest({ tabId, requestId }) {
  const activity = tabRequests.get(tabId);
  if (activity?.inFlight.delete(requestId)) activity.lastFinished = performance.now();
}

browser.webRequest.onBeforeRequest.addListener(startObservedRequest, observedRequests);
browser.webRequest.onCompleted.addListener(finishObservedRequest, observedRequests);
browser.webRequest.onErrorOccurred.addListener(finishObservedRequest, observedRequests);

browser.tabs.onRemoved.addListener((tabId) => {
  _tabClaims.delete(tabId);
  tabRequests.delete(tabId);
});

/**
 * Handle tab.list command — list all open tabs with claim status
 */
async function handleTabList(message) {
  try {
    const tabs = await browser.tabs.query({});
    const result = tabs.map(tab => ({
      tab_id: tab.id,
      url: tab.url,
      title: tab.title,
      status: tab.status,
      active: tab.active,
      claimed_by: _tabClaims.get(tab.id) || null
    }));
    wsManager.send({
      type: 'tab.list.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: true, tabs: result }
    });
  } catch (error) {
    wsManager.send({
      type: 'tab.list.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: error.message }
    });
  }
}

function sendTabResult(message, payload) {
  wsManager.send({
    type: `${message.type}.result`,
    session_id: currentSessionId,
    correlation_id: message.id,
    payload
  });
}

function claimError(tabId, agentId) {
  const owner = _tabClaims.get(tabId);
  return owner && owner !== agentId
    ? `Tab ${tabId} is claimed by agent ${owner}. Use cobrowser_tab_list to find an available tab or ask the owner to release it.`
    : null;
}

function hasAgentId(agentId) {
  return typeof agentId === 'string' && agentId.trim().length > 0;
}

/** Open a tab and claim it for the requesting agent when one is supplied. */
async function handleTabNew(message) {
  const { url, agent_id: agentId } = message.payload ?? {};
  if (agentId && !hasAgentId(agentId)) {
    sendTabResult(message, { success: false, error: 'agent_id must be a non-empty string' });
    return;
  }
  try {
    const waitUntil = performance.now() + 750;
    let tab = await browser.tabs.create(url ? { url } : {});
    if (hasAgentId(agentId)) _tabClaims.set(tab.id, agentId);
    // Some Firefox profiles need an explicit update to honor the requested URL.
    if (url && (!tab.url || tab.url === 'about:blank')) {
      try {
        tab = await browser.tabs.update(tab.id, { url });
      } catch (error) {
        if (_tabClaims.get(tab.id) === agentId) _tabClaims.delete(tab.id);
        throw error;
      }
    }
    for (;;) {
      // The initial blank document can report complete before the requested URL loads.
      const pendingUrl = url && url !== 'about:blank' && (!tab.url || tab.url === 'about:blank');
      const complete = tab.status === 'complete' && !pendingUrl;
      const remaining = waitUntil - performance.now();
      if (complete || remaining <= 0) {
        sendTabResult(message, {
          success: true, tab_id: tab.id, claimed_by: _tabClaims.get(tab.id) ?? null,
          url: tab.url ?? null, title: tab.title ?? null, status: complete ? 'complete' : 'loading'
        });
        return;
      }
      await pause(Math.min(50, remaining));
      tab = await browser.tabs.get(tab.id);
    }
  } catch (error) {
    sendTabResult(message, { success: false, error: error.message });
  }
}

/** Close an explicit tab, respecting any existing claim. */
async function handleTabClose(message) {
  const { tab_id: tabId, agent_id: agentId } = message.payload ?? {};
  if (tabId == null) {
    sendTabResult(message, { success: false, error: 'tab_id is required' });
    return;
  }
  const error = claimError(tabId, agentId);
  if (error) {
    sendTabResult(message, { success: false, error });
    return;
  }
  try {
    await browser.tabs.remove(tabId);
    _tabClaims.delete(tabId);
    sendTabResult(message, { success: true });
  } catch (failure) {
    sendTabResult(message, { success: false, error: failure.message });
  }
}

/** Record an exclusive claim for an identified agent on an existing tab. */
async function handleTabClaim(message) {
  const { tab_id: tabId, agent_id: agentId } = message.payload ?? {};
  if (tabId == null || !hasAgentId(agentId)) {
    sendTabResult(message, { success: false, error: 'tab_id and a non-empty agent_id are required' });
    return;
  }
  try {
    await browser.tabs.get(tabId);
  } catch (error) {
    sendTabResult(message, { success: false, error: `Tab ${tabId} not found: ${error.message}` });
    return;
  }
  const error = claimError(tabId, agentId);
  if (error) {
    sendTabResult(message, { success: false, error });
    return;
  }
  _tabClaims.set(tabId, agentId);
  sendTabResult(message, { success: true, tab_id: tabId, agent_id: agentId });
}

/** Release an existing claim if the caller is its owner. */
function handleTabRelease(message) {
  const { tab_id: tabId, agent_id: agentId } = message.payload ?? {};
  const error = tabId == null ? 'tab_id is required' : claimError(tabId, agentId);
  if (error) {
    sendTabResult(message, { success: false, error });
    return;
  }
  _tabClaims.delete(tabId);
  sendTabResult(message, { success: true });
}

/** Resolve an explicit or active tab and verify ownership before dispatch. */
async function resolveCommandTab(message) {
  const { tab_id: requestedTabId, agent_id: agentId } = message.payload ?? {};
  let tab;
  if (requestedTabId != null) {
    try {
      tab = await browser.tabs.get(requestedTabId);
    } catch (error) {
      return { error: `Tab ${requestedTabId} not found: ${error?.message ?? error}` };
    }
  } else {
    [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab) return { error: 'No active tab' };
  }
  const error = claimError(tab.id, agentId);
  return error ? { error } : { tab };
}

/** Resolve the actual foreground target before service-side native input. */
async function handleNativeTargetCheck(message) {
  const { tab, error } = await resolveCommandTab(message);
  if (!tab) {
    sendTabResult(message, { success: false, error });
    return;
  }
  const [front] = await browser.tabs.query({ active: true, currentWindow: true });
  const refusal = front?.id !== tab.id
    ? `Tab ${tab.id} is not in front`
    : claimError(tab.id, message.payload?.agent_id);
  sendTabResult(message, refusal ? { success: false, error: refusal } : { success: true });
}

/**
 * Check if native mouse/keyboard control is allowed
 * @returns {Promise<boolean>}
 */
async function isNativeControlAllowed() {
  const { allowNativeControl } = await browser.storage.local.get('allowNativeControl');
  return allowNativeControl === true;
}

/**
 * Revoke native control permission (called on emergency stop)
 */
async function revokeNativeControl() {
  await browser.storage.local.set({ allowNativeControl: false });
  console.log('[Co-Browser] Native control permission revoked');
}

/**
 * Initialize the extension
 */
async function initialize() {
  console.log('[Co-Browser] Initializing extension...');

  // Create managers
  sessionManager = new SessionManager();
  wsManager = new WebSocketManager(CONFIG.serviceUrl);
  messageRouter = new MessageRouter(sessionManager, wsManager);

  // Load saved sessions
  await sessionManager.loadFromStorage();

  // Set up WebSocket event handlers
  setupWebSocketHandlers();

  // Set up message router event handlers
  setupRouterHandlers();

  // Set up browser event handlers
  setupBrowserHandlers();

  // Set up context menu
  setupContextMenu();

  console.log('[Co-Browser] Extension initialized');
}

/**
 * Set up WebSocket event handlers
 */
function setupWebSocketHandlers() {
  wsManager.on('connected', async (event) => {
    console.log('[Co-Browser] Connected to service:', event.sessionId);
    currentSessionId = event.sessionId;

    // Update badge to show connected
    browser.browserAction.setBadgeText({ text: 'ON' });
    browser.browserAction.setBadgeBackgroundColor({ color: '#4CAF50' });

    // Sync native control permission state with Python server
    const { allowNativeControl } = await browser.storage.local.get('allowNativeControl');
    wsManager.send({
      type: 'native.permission',
      session_id: currentSessionId,
      payload: { allowed: allowNativeControl === true }
    });
    console.log('[Co-Browser] Synced native permission:', allowNativeControl === true);

    // Notify all tabs
    notifyAllTabs({ type: 'connection.established', sessionId: currentSessionId });
  });

  wsManager.on('disconnected', (event) => {
    console.log('[Co-Browser] Disconnected from service:', event.reason);

    // Release all tab claims — agents are gone, stale claims block new agents
    _tabClaims.clear();
    console.log('[Co-Browser] Cleared all tab claims on disconnect');

    // Update badge to show disconnected
    browser.browserAction.setBadgeText({ text: 'OFF' });
    browser.browserAction.setBadgeBackgroundColor({ color: '#F44336' });

    // Notify all tabs
    notifyAllTabs({ type: 'connection.lost' });
  });

  wsManager.on('message', async (message) => {
    console.log('[Co-Browser] Received message:', message.type);

    // Route the message
    const result = await messageRouter.route(message);

    // Handle tab management commands
    if (message.type.startsWith('tab.')) {
      if (message.type === 'tab.list') {
        await handleTabList(message);
      } else if (message.type === 'tab.new') {
        await handleTabNew(message);
      } else if (message.type === 'tab.close') {
        await handleTabClose(message);
      } else if (message.type === 'tab.claim') {
        await handleTabClaim(message);
      } else if (message.type === 'tab.release') {
        handleTabRelease(message);
      } else if (message.type === 'tab.checkNativeTarget') {
        await handleNativeTargetCheck(message);
      }
      return;
    }

    // Handle commands
    if (message.type.startsWith('command.')) {
      // Handle navigation in background script (content scripts can't navigate)
      if (message.type === 'command.navigate') {
        await handleNavigateCommand(message);
      } else if (message.type === 'command.screenshot') {
        await handleScreenshotCommand(message);
      } else if (message.type === 'command.nativeClick') {
        await handleNativeClickCommand(message);
      } else if (message.type === 'command.nativeType') {
        await handleNativeTypeCommand(message);
      } else if (message.type === 'command.nativeHotkey') {
        await handleNativeHotkeyCommand(message);
      } else {
        await forwardCommandToTab(message);
      }
    }
  });

  wsManager.on('error', (error) => {
    console.error('[Co-Browser] WebSocket error:', error);
  });
}

/**
 * Set up message router event handlers
 */
function setupRouterHandlers() {
  messageRouter.on('handoff', (event) => {
    console.log('[Co-Browser] Handoff requested:', event.reason);

    // Show notification to user
    browser.notifications.create({
      type: 'basic',
      iconUrl: browser.runtime.getURL('icons/icon-48.svg'),
      title: 'Co-Browser: Your Help Needed',
      message: event.message || `Claude needs your help: ${event.reason}`
    });

    // Notify active tab to show handoff UI
    notifyActiveTab({
      type: 'handoff.show',
      reason: event.reason,
      message: event.message
    });
  });

  messageRouter.on('resume', (event) => {
    console.log('[Co-Browser] Automation resumed');

    // Notify active tab to hide handoff UI
    notifyActiveTab({
      type: 'handoff.hide'
    });
  });

  messageRouter.on('emergency', (event) => {
    console.log('[Co-Browser] Emergency handoff:', event.reason);

    // Show urgent notification
    browser.notifications.create({
      type: 'basic',
      iconUrl: browser.runtime.getURL('icons/icon-48.svg'),
      title: 'Co-Browser: Immediate Help Needed',
      message: `Claude detected: ${event.reason}. Please take over.`,
      priority: 2
    });
  });
}

/**
 * Set up browser event handlers
 */
function setupBrowserHandlers() {
  // Listen for messages from content scripts
  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleContentScriptMessage(message, sender).then(sendResponse);
    return true; // Keep channel open for async response
  });

  // Listen for tab updates
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === 'complete' && currentSessionId) {
      // Update session with current URL
      sessionManager.updateState(currentSessionId, {
        currentUrl: tab.url,
        title: tab.title
      });

      // Send state update to service
      wsManager.send({
        type: 'state.update',
        session_id: currentSessionId,
        payload: {
          url: tab.url,
          title: tab.title
        }
      });
    }
  });

  // Listen for keyboard commands
  browser.commands.onCommand.addListener((command) => {
    handleKeyboardCommand(command);
  });
}

/**
 * Set up context menu
 */
function setupContextMenu() {
  browser.contextMenus.create({
    id: 'ask-claude',
    title: 'Ask Claude...',
    contexts: ['page', 'selection', 'link', 'image']
  });

  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'ask-claude') {
      // Send message to content script to show command modal
      browser.tabs.sendMessage(tab.id, {
        type: 'contextmenu.askClaude',
        selectionText: info.selectionText,
        linkUrl: info.linkUrl,
        srcUrl: info.srcUrl,
        pageUrl: info.pageUrl
      }, { frameId: 0 });
    }
  });
}

/**
 * Handle messages from content scripts
 */
async function handleContentScriptMessage(message, sender) {
  console.log('[Co-Browser] Content script message:', message.type);

  switch (message.type) {
    case 'state.captured':
      // Forward captured state to service
      wsManager.send({
        type: 'state.captured',
        session_id: currentSessionId,
        payload: message.state
      });
      return { success: true };

    case 'security.detected':
      // Handle security detection (CAPTCHA, login page, etc.)
      if (message.hasCaptcha || message.isLoginPage) {
        messageRouter.route({
          id: generateId(),
          type: 'handoff.emergency',
          session_id: currentSessionId,
          payload: {
            reason: message.hasCaptcha ? 'captcha_detected' : 'login_page',
            captchaType: message.captchaType
          }
        });
      }
      return { success: true };

    case 'handoff.resume':
      // User clicked resume button
      if (currentSessionId) {
        sessionManager.resumeAutomation(currentSessionId);
        wsManager.send({
          type: 'handoff.complete',
          session_id: currentSessionId,
          payload: {}
        });
      }
      return { success: true };

    case 'getSessionInfo':
      return {
        sessionId: currentSessionId,
        controlMode: currentSessionId ? sessionManager.getControlMode(currentSessionId) : null,
        connected: wsManager.getState() === 'connected'
      };

    case 'handoff.request':
      // Popup requesting to switch to human control
      if (currentSessionId) {
        sessionManager.setControlMode(currentSessionId, 'HUMAN');
        notifyActiveTab({ type: 'mode.changed', mode: 'HUMAN' });
        wsManager.send({
          type: 'handoff.request',
          session_id: currentSessionId,
          payload: { reason: 'user_request' }
        });
      }
      return { success: true, mode: 'HUMAN' };

    case 'handoff.complete':
      // Popup requesting to resume AI control
      if (currentSessionId) {
        sessionManager.resumeAutomation(currentSessionId);
        notifyActiveTab({ type: 'mode.changed', mode: 'CLAUDE' });
        wsManager.send({
          type: 'handoff.complete',
          session_id: currentSessionId,
          payload: {}
        });
      }
      return { success: true, mode: 'CLAUDE' };

    case 'command.natural':
      // Natural language command from context menu
      if (currentSessionId) {
        console.log('[Co-Browser] Natural command:', message.text);
        wsManager.send({
          type: 'command.natural',
          session_id: currentSessionId,
          payload: {
            text: message.text,
            context: message.context
          }
        });
      }
      return { success: true };

    case 'native.permission.sync':
      // Sync native control permission with Python server
      console.log('[Co-Browser] Native permission sync:', message.allowed);
      if (currentSessionId) {
        wsManager.send({
          type: 'native.permission',
          session_id: currentSessionId,
          payload: { allowed: message.allowed }
        });
      }
      return { success: true };

    default:
      console.warn('[Co-Browser] Unknown message type:', message.type);
      return { success: false, error: 'Unknown message type' };
  }
}

/**
 * Handle keyboard commands
 */
function handleKeyboardCommand(command) {
  console.log('[Co-Browser] Keyboard command:', command);

  switch (command) {
    case 'toggle-control':
      if (currentSessionId) {
        const currentMode = sessionManager.getControlMode(currentSessionId);
        const newMode = currentMode === 'CLAUDE' ? 'HUMAN' : 'CLAUDE';
        sessionManager.setControlMode(currentSessionId, newMode);
        notifyActiveTab({ type: 'mode.changed', mode: newMode });
      }
      break;

    case 'resume-automation':
      if (currentSessionId) {
        sessionManager.resumeAutomation(currentSessionId);
        wsManager.send({
          type: 'handoff.complete',
          session_id: currentSessionId,
          payload: {}
        });
      }
      break;

    case 'emergency-stop':
      if (currentSessionId) {
        // Revoke native mouse/keyboard control permission
        revokeNativeControl();

        // Cancel any in-progress native automation on the Python server
        wsManager.send({
          type: 'native.cancel',
          session_id: currentSessionId,
          payload: {}
        });

        sessionManager.setControlMode(currentSessionId, 'HUMAN');
        notifyActiveTab({ type: 'mode.changed', mode: 'HUMAN' });
        wsManager.send({
          type: 'handoff.emergency',
          session_id: currentSessionId,
          payload: { reason: 'user_emergency_stop' }
        });
      }
      break;
  }
}

/**
 * Wait for a tab to finish loading after navigation.
 * Resolves when tabs.onUpdated fires with status === 'complete' for the given tab.
 */
function waitForTabLoad(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      browser.tabs.onUpdated.removeListener(listener);
      reject(new Error('Navigation timed out after ' + timeoutMs + 'ms'));
    }, timeoutMs);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        clearTimeout(timeout);
        browser.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    browser.tabs.onUpdated.addListener(listener);
  });
}

/**
 * Wait for the content script to be ready by pinging it.
 * The content script handles 'command.navigate' with a simple {success: true} ack.
 */
async function waitForContentScript(tabId, maxRetries = 15, delayMs = 200) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const reply = await browser.tabs.sendMessage(tabId, { type: 'command.navigate' }, { frameId: 0 });
      if (reply?.success) return;
    } catch (e) {
      // The new document may not have a listener yet.
    }
    if (attempt < maxRetries - 1) await pause(delayMs);
  }
  throw new Error('Content script not ready after navigation');
}

/**
 * Handle navigate command - navigates a tab to a URL.
 * Respects tab_id routing and claim semantics.
 * Waits for page load AND content script readiness before returning success.
 */
async function handleNavigateCommand(message) {
  const url = message.payload?.url;
  if (!url) {
    console.error('[Co-Browser] Navigate command missing URL');
    return { success: false, error: 'Missing URL' };
  }

  console.log('[Co-Browser] Navigating to:', url);

  try {
    const { tab, error } = await resolveCommandTab(message);
    if (!tab) throw new Error(error);
    const tabId = tab.id;

    // Start navigation and wait for page load completion
    const loadPromise = waitForTabLoad(tabId);
    await browser.tabs.update(tabId, { url });
    await loadPromise;

    // Wait for content script to initialize and respond to messages
    await waitForContentScript(tabId);

    console.log('[Co-Browser] Navigation complete, content script ready:', url);

    // Send success response back to service
    wsManager.send({
      type: 'command.navigate.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: true, url }
    });

    return { success: true };
  } catch (error) {
    console.error('[Co-Browser] Navigation failed:', error);
    wsManager.send({
      type: 'command.navigate.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: error.message }
    });
    return { success: false, error: error.message };
  }
}

/**
 * Capture the visible tab in the requested window as a scaled JPEG.
 */
async function handleScreenshotCommand(message) {
  console.log('[Co-Browser] Taking screenshot');

  try {
    const { tab, error } = await resolveCommandTab(message);
    if (!tab) throw new Error(error);
    const { id: tabId, windowId } = tab;
    const notInFront = `Tab ${tabId} is not in front`;
    if (!tab.active) throw new Error(notInFront);

    const zoom = await browser.tabs.getZoom(tabId);
    let viewport;
    try {
      [viewport] = await browser.tabs.executeScript(tabId, {
        frameId: 0,
        code: '({ width: window.innerWidth, height: window.innerHeight })'
      });
    } catch (error) {
      console.debug('[Co-Browser] Using tab dimensions for screenshot:', error.message);
    }
    // Tab dimensions are in unzoomed CSS pixels, including on pages that refuse script injection.
    viewport ??= { width: Math.round(tab.width / zoom), height: Math.round(tab.height / zoom) };
    if (!(viewport.width > 0 && viewport.height > 0)) {
      throw new Error('Could not measure the visible tab viewport');
    }

    const capture = async (scale) => {
      // Discard a capture if selection changed, even if the original tab is active again.
      let activationChanged = false;
      const recordActivation = (event) => {
        if (event.windowId === windowId) activationChanged = true;
      };
      browser.tabs.onActivated.addListener(recordActivation);
      let url;
      try {
        const before = await browser.tabs.get(tabId);
        if (!before.active || before.windowId !== windowId) throw new Error(notInFront);
        url = await browser.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 60, scale });
        const after = await browser.tabs.get(tabId);
        if (activationChanged || !after.active || after.windowId !== windowId) throw new Error(notInFront);
      } finally {
        browser.tabs.onActivated.removeListener(recordActivation);
      }
      const prefix = 'data:image/jpeg;base64,';
      if (!url.startsWith(prefix)) throw new Error('Firefox did not return a JPEG screenshot');
      const image = new Image();
      image.src = url;
      await image.decode();
      return { data: url.slice(prefix.length), width: image.naturalWidth };
    };

    const maxBase64Length = 350_000;
    const cssSide = Math.max(viewport.width, viewport.height);
    // Firefox draws at the requested scale times full page zoom. Tab dimensions also cover viewport rounding.
    const captureSide = Math.max(cssSide * zoom, tab.width, tab.height);
    const requestedScale = Math.min(1568, cssSide) / captureSide;
    let screenshot = await capture(requestedScale);
    if (screenshot.data.length > maxBase64Length) {
      screenshot = await capture(requestedScale / 2);
    }
    wsManager.send({
      type: 'command.screenshot.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: {
        success: true,
        data: screenshot.data,
        scale: screenshot.width / viewport.width,
        viewport,
        over_base64_limit: screenshot.data.length > maxBase64Length
      }
    });

    return { success: true };
  } catch (error) {
    console.error('[Co-Browser] Screenshot failed:', error);
    wsManager.send({
      type: 'command.screenshot.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: error.message }
    });
    return { success: false, error: error.message };
  }
}

/**
 * Handle native click command - uses OS-level mouse click via pyautogui
 */
async function handleNativeClickCommand(message) {
  // Check permission first
  if (!await isNativeControlAllowed()) {
    console.warn('[Co-Browser] Native control not allowed');
    wsManager.send({
      type: 'command.nativeClick.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: 'Native control not enabled. Enable it in the extension popup.' }
    });
    return { success: false, error: 'Native control not enabled' };
  }

  const { selector, xpath, index } = message.payload || {};
  console.log('[Co-Browser] Native click:', { selector, xpath, index });

  try {
    // Get screen coordinates from content script
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    if (tabs.length === 0) {
      throw new Error('No active tab');
    }

    const coordsResult = await browser.tabs.sendMessage(tabs[0].id, {
      type: 'command.getScreenCoordinates',
      payload: { selector, xpath, index }
    }, { frameId: 0 });

    if (!coordsResult.success) {
      throw new Error(coordsResult.error || 'Failed to get screen coordinates');
    }

    const { screenX, screenY } = coordsResult;

    // Send native click command to Python server
    wsManager.send({
      type: 'native.click',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { screenX, screenY }
    });

    return { success: true };
  } catch (error) {
    console.error('[Co-Browser] Native click failed:', error);
    wsManager.send({
      type: 'command.nativeClick.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: error.message }
    });
    return { success: false, error: error.message };
  }
}

/**
 * Handle native type command - uses OS-level keyboard input via pyautogui
 */
async function handleNativeTypeCommand(message) {
  // Check permission first
  if (!await isNativeControlAllowed()) {
    console.warn('[Co-Browser] Native control not allowed');
    wsManager.send({
      type: 'command.nativeType.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: 'Native control not enabled. Enable it in the extension popup.' }
    });
    return { success: false, error: 'Native control not enabled' };
  }

  const { text } = message.payload || {};
  console.log('[Co-Browser] Native type:', text?.substring(0, 50));

  try {
    // Send native type command to Python server
    wsManager.send({
      type: 'native.type',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { text }
    });

    return { success: true };
  } catch (error) {
    console.error('[Co-Browser] Native type failed:', error);
    wsManager.send({
      type: 'command.nativeType.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: error.message }
    });
    return { success: false, error: error.message };
  }
}

/**
 * Handle native hotkey command - uses OS-level key combinations via pyautogui
 */
async function handleNativeHotkeyCommand(message) {
  // Check permission first
  if (!await isNativeControlAllowed()) {
    console.warn('[Co-Browser] Native control not allowed');
    wsManager.send({
      type: 'command.nativeHotkey.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: 'Native control not enabled. Enable it in the extension popup.' }
    });
    return { success: false, error: 'Native control not enabled' };
  }

  const { keys } = message.payload || {};
  console.log('[Co-Browser] Native hotkey:', keys);

  try {
    // Send native hotkey command to Python server
    wsManager.send({
      type: 'native.hotkey',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { keys }
    });

    return { success: true };
  } catch (error) {
    console.error('[Co-Browser] Native hotkey failed:', error);
    wsManager.send({
      type: 'command.nativeHotkey.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: error.message }
    });
    return { success: false, error: error.message };
  }
}

const frameReads = new Set(['command.getStructure', 'command.queryAll', 'command.read', 'command.getSection']);
const readCommands = new Set([...frameReads, 'command.getIdentity', 'command.getState']);
const frameActions = new Set(['command.click', 'command.doubleclick', 'command.rightclick', 'command.drag',
  'command.type', 'command.scroll']);
const missingReceiver = Symbol('missing receiver');
const frameTimedOut = Symbol('frame timed out');
const hiddenFrame = Symbol('hidden frame');
const clickQueues = new Map();
const failure = error => ({ success: false, error });
const pause = delay => new Promise(resolve => setTimeout(resolve, delay));

function tabIsSettled(tabId) {
  const activity = tabRequests.get(tabId);
  if (!activity) return true;
  const now = performance.now();
  for (const [requestId, started] of activity.inFlight) {
    if (now - started > 30_000) activity.inFlight.delete(requestId);
  }
  return activity.inFlight.size === 0 && now - activity.lastFinished >= 300;
}

async function waitForTabToSettle(tabId, deadline) {
  const waitUntil = performance.now() + 3000;
  while (!tabIsSettled(tabId)) {
    const remaining = Math.min(waitUntil - performance.now(), deadline - Date.now() - 500);
    if (remaining <= 0) return false;
    await pause(Math.min(50, remaining));
  }
  return true;
}

function sendToFrame(tabId, frameId, type, payload) {
  return browser.tabs.sendMessage(tabId, { type, payload }, { frameId });
}

function frameRouter(tabId, deadline) {
  // Leave time to relay a probe failure before the service's command timeout elapses.
  const probeDeadline = deadline - 25;
  async function send(frameId, type, payload) {
    if (Date.now() >= deadline) return frameTimedOut;
    try {
      return (await sendToFrame(tabId, frameId, type, payload)) ?? missingReceiver;
    } catch (error) {
      if (/Could not establish connection|Receiving end does not exist|Invalid frame ID/i.test(error.message)) {
        return missingReceiver;
      }
      return failure(error.message);
    }
  }

  async function probe(frameId, type, payload) {
    const expiresAt = frameId === 0 ? probeDeadline : Math.min(probeDeadline, Date.now() + 5000);
    let timer;
    try {
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => resolve(frameTimedOut), Math.max(0, expiresAt - Date.now()));
      });
      return await Promise.race([send(frameId, type, payload), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  return { tabId, send, probe, probeDeadline };
}

async function renderedFrames(router, visibilityProbes = new Map()) {
  const tree = await router.probe(0, 'frame.tree');
  if (!tree?.children) return null;
  const frames = [];
  function visit({ id, children }, visible) {
    if (id < 0) return;
    frames.push({ id, visible });
    if (!children.length) return;
    const hidden = visible.then(show => {
      if (!show) return false;
      if (!visibilityProbes.has(id)) {
        visibilityProbes.set(id, router.probe(id, 'frame.hiddenChildren').finally(() => visibilityProbes.delete(id)));
      }
      return visibilityProbes.get(id);
    });
    for (const child of children) {
      visit(child, hidden.then(result => result !== false && (!Array.isArray(result) || !result.includes(child.id))));
    }
  }
  visit(tree, Promise.resolve(true));
  return frames.sort((a, b) => a.id - b.id);
}

async function probeVisible(router, frame, type, payload) {
  return await frame.visible ? router.probe(frame.id, type, payload) : hiddenFrame;
}

async function hasNamedFrame(router, name) {
  const tree = await router.probe(0, 'frame.tree');
  const frameIds = [];
  function visit({ id, children }) {
    if (id < 0) return;
    frameIds.push(id);
    children.forEach(visit);
  }
  visit(tree?.children ? tree : { id: 0, children: [] });
  const matches = await Promise.all(frameIds.map(id => router.probe(id, 'frame.hasNamedTarget', { name })));
  return matches.includes(true);
}

async function clickWithTabResult(router, frameId, payload) {
  const tabId = router.tabId;
  const created = new Set();
  const destinations = new Map();
  const tabCreated = (tab) => {
    if (tab.openerTabId !== tabId) return;
    created.add(tab.id);
    destinations.set(tab.id, new Set(tab.url ? [tab.url] : []));
  };
  const tabUpdated = (id, change, tab) => {
    if (tab.openerTabId !== tabId && !created.has(id)) return;
    const url = change.url ?? (change.status === 'loading' ? tab.url : null);
    if (!url) return;
    if (!destinations.has(id)) destinations.set(id, new Set());
    destinations.get(id).add(url);
  };
  const opened = (id, url) => ({ success: true, new_tab: true, tab_id: id, url, message: 'Opened a new tab' });

  try {
    browser.tabs.onCreated.addListener(tabCreated);
    browser.tabs.onUpdated.addListener(tabUpdated);
    const click = await router.send(frameId, 'command.click', payload);
    if (!click?.new_tab_link) return click;
    const { new_tab_link: link, ...result } = click;
    const named = link.target !== '_blank';
    const reusedNamedTab = () => named && [...destinations].some(([id, urls]) => !created.has(id) && urls.has(link.url));
    const observeUntil = Math.min(router.probeDeadline, Date.now() + 400);
    for (;;) {
      const match = [...created].find(id => destinations.get(id)?.has(link.url));
      if (match !== undefined) {
        const tab = await browser.tabs.get(match);
        return opened(match, tab.url && tab.url !== 'about:blank' ? tab.url : link.url);
      }
      if (reusedNamedTab()) return result;
      const remaining = observeUntil - Date.now();
      if (remaining <= 0) break;
      await pause(Math.min(25, remaining));
    }

    const namedFrame = named && !created.size && await hasNamedFrame(router, link.target);
    let opener;
    if (!created.size && !namedFrame && !reusedNamedTab()) opener = await browser.tabs.get(tabId);

    // A browser-created tab may have redirected before its first URL update.
    // Do not open a second tab while an existing candidate is still loading.
    if (created.size === 1) {
      const [id] = created;
      const tab = await browser.tabs.get(id);
      return opened(id, tab.url && tab.url !== 'about:blank' ? tab.url : link.url);
    }
    if (created.size) return failure('Firefox opened a tab but did not confirm the link destination');
    if (namedFrame || reusedNamedTab()) return result;
    if (Date.now() >= router.probeDeadline) return failure('Timed out before opening a new tab');

    const tab = await browser.tabs.create({ url: link.url, openerTabId: tabId, windowId: opener.windowId, active: true });
    return opened(tab.id, link.url);
  } catch (error) {
    return failure(`Could not open a new tab: ${error.message}`);
  } finally {
    browser.tabs.onCreated.removeListener(tabCreated);
    browser.tabs.onUpdated.removeListener(tabUpdated);
  }
}

function dispatchClick(router, frameId, payload) {
  // In-flight clicks from the same opener must not claim the same browser tab event.
  const previous = clickQueues.get(router.tabId) ?? Promise.resolve();
  const next = previous.then(() => clickWithTabResult(router, frameId, payload)).finally(() => {
    if (clickQueues.get(router.tabId) === next) clickQueues.delete(router.tabId);
  });
  clickQueues.set(router.tabId, next);
  return next;
}

async function locatePoint(router, point, allowEmptyTop = false) {
  let frameId = 0;
  while (frameId >= 0) {
    const hit = await router.probe(frameId, 'frame.hitTest', { ...point, allowEmpty: allowEmptyTop && frameId === 0 });
    if (hit === missingReceiver || hit === frameTimedOut) break;
    if (hit.success === false) return { ...hit, ...frameReadMetadata([hit]) };
    if (hit.frameId === undefined) return { frameId, point: hit.point };
    ({ frameId, point } = hit);
  }
  return failure('The frame at the viewport point is unavailable');
}

function frameLocator(frameId, kind, locator, index) {
  return `@frame[${frameId},${kind}${index === undefined ? '' : `,${index}`}]:${locator}`;
}

function parseFrameLocator(locator) {
  const match = /^@frame\[(\d+),(selector|xpath)(?:,(\d+))?\]:([\s\S]+)$/.exec(locator);
  if (!match) return null;
  const [, frameId, kind, index, value] = match;
  return { frameId: Number(frameId), kind, value, index: index === undefined ? undefined : Number(index) };
}

const structureLists = ['open_regions', 'landmarks', 'headings', 'actions', 'repeated_regions'];

function qualifyLocators(result, frameId) {
  if (frameId === 0) return result;
  const keys = [...structureLists, 'inputs', 'buttons', 'links', 'suggestions'];
  for (const key of keys) {
    for (const row of result[key] || []) {
      if (row.selector) row.selector = frameLocator(frameId, 'selector', row.selector);
      if (row.item_selector) row.item_selector = frameLocator(frameId, 'selector', row.item_selector);
      if (row.xpath) row.xpath = frameLocator(frameId, 'xpath', row.xpath);
    }
  }
  return result;
}

function frameReadMetadata(replies, listingFailed = false, readErrors = []) {
  const sensitive = replies.filter(reply => reply?.skipped_reason === 'sensitive').length;
  const skipped = replies.filter(reply => reply === missingReceiver || reply === frameTimedOut).length +
    sensitive + readErrors.length;
  const reasons = { ...(sensitive && { sensitive }), ...(readErrors.length && { read_failed: readErrors.length }) };
  return {
    ...(replies.some(reply => reply?.withheld === true) && { withheld: true }),
    ...(skipped && { skipped_frames: skipped }),
    ...((sensitive || readErrors.length) && { skipped_frame_reasons: reasons }),
    ...(readErrors.length && { frame_read_errors: readErrors }),
    ...(listingFailed && { frame_listing_error: 'Frames could not be listed' })
  };
}

async function collectFrameReads(router, type, payload, listed, locator) {
  const framesToRead = listed ?? [{ id: 0, visible: true }];
  const replies = await Promise.all(framesToRead.map(frame => probeVisible(router, frame, type, payload)));
  const readErrors = replies.flatMap((reply, i) => {
    const id = framesToRead[i].id;
    return id && reply?.success === false && reply.skipped_reason !== 'sensitive' ?
      [{ frame_id: id, error: reply.error || 'Unknown frame read error' }] : [];
  });
  const frames = replies.flatMap((reply, i) => typeof reply !== 'symbol' && reply.success !== false ?
    [[framesToRead[i].id, reply]] : []);
  let combined = replies.find(reply => typeof reply !== 'symbol') || failure(locator ? 'The locator frame is gone. Read the page again.' :
    'No document was available to read');
  if (frames.length && type === 'command.getStructure') {
    combined = { ...Object.fromEntries(structureLists.map(key => [key, []])), counts: {}, scroll_pages: 1 };
    for (const [id, reply] of frames) {
      qualifyLocators(reply, id);
      for (const key of structureLists) combined[key].push(...(reply[key] ?? []));
      for (const [key, value] of Object.entries(reply.counts)) combined.counts[key] = (combined.counts[key] || 0) + value;
      combined.scroll_pages = Math.max(combined.scroll_pages, reply.scroll_pages);
    }
    combined.open_regions = combined.open_regions.slice(0, 10);
  } else if (frames.length) {
    const elements = [];
    let total = 0;
    let indexOffset = 0;
    let iframeScoped = 0;
    let childContributed = false;
    let legacyTotal;
    const kind = payload.selector ? 'selector' : 'xpath';
    for (const [id, reply] of frames) {
      for (const row of reply.elements.slice(0, (payload.limit || 50) - elements.length)) {
        const { selector_check_failed, ...element } = row;
        element.index = indexOffset + row.index;
        if (id) {
          const exact = frameLocator(id, kind, payload[kind], row.index);
          if (!selector_check_failed) element.selector = row.selector ? frameLocator(id, 'selector', row.selector) : exact;
          element.xpath = row.xpath ? frameLocator(id, 'xpath', row.xpath) : exact;
          element.iframe = true;
          iframeScoped++;
        }
        elements.push(element);
      }
      total += reply.total;
      if (id) childContributed ||= reply.total > 0;
      else legacyTotal = reply.legacy_total;
      indexOffset += reply.index_span;
    }
    if (!childContributed && legacyTotal !== undefined) total = legacyTotal;
    combined = { success: true, count: elements.length, elements, total, iframe_scoped: iframeScoped };
  }
  return { ...combined, ...frameReadMetadata(replies, listed === null, readErrors) };
}

function selectorMatch(frames, index, locator) {
  let timedOutAhead = false;
  for (const { id, pending, reply } of frames) {
    if (pending || reply === undefined) return { pending: true };
    if (reply === frameTimedOut) timedOutAhead = true;
    if (reply === missingReceiver && locator) {
      return { error: 'The locator frame is gone. Read the page again.' };
    }
    if (reply.skipped_reason === 'sensitive' && !locator) continue;
    if (reply.success === false) return { error: reply.error };
    if (typeof reply === 'symbol') continue;
    if (index >= 0 && index < reply.count) {
      return { frameId: id, index, ready: reply.ready?.[index] ?? true, timedOutAhead };
    }
    index -= reply.count;
  }
  return { timedOutAhead };
}

async function waitForSelectorUpdate(pending, delay) {
  if (delay === Infinity) return Promise.race(pending);
  let timer;
  try {
    const tick = new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, delay)); });
    await Promise.race([...pending, tick]);
  } finally {
    clearTimeout(timer);
  }
}

async function locateSelector(router, type, payload, locator) {
  // Drag, selector scrolling, and section capture previously used a single lookup.
  const waitForGeometry = !['command.drag', 'command.scroll', 'command.getSection'].includes(type);
  const start = Date.now();
  const deadline = Math.min(router.probeDeadline, start + (waitForGeometry ? 3000 : 0));
  const options = { ...payload, waitForGeometry };
  const firstFrame = { id: locator?.frameId ?? 0, visible: true };
  const states = new Map([[firstFrame.id, firstFrame]]);
  const visibilityProbes = new Map();
  let frames = [firstFrame];
  let listing;
  let listingFailed = false;
  let nextPoll = start + 100;

  function refreshFrames() {
    listing = renderedFrames(router, visibilityProbes).then(listed => {
      listingFailed = listed === null;
      frames = (listed ?? [firstFrame]).map(({ id, visible }) => {
        const state = states.get(id) ?? { id };
        state.visible = visible;
        states.set(id, state);
        return state;
      });
      listing = null;
    });
  }

  function startProbe(frame) {
    frame.pending = probeVisible(router, frame, 'frame.match', options).then(reply => {
      frame.reply = reply;
      frame.pending = null;
    });
  }

  if (!locator) refreshFrames();
  for (;;) {
    for (const frame of frames) {
      if (!frame.pending && frame.reply === undefined) startProbe(frame);
    }

    const result = selectorMatch(frames, payload.index ?? 0, locator);
    const metadata = () => frameReadMetadata(frames.map(frame => frame.reply), listingFailed);
    const expired = Date.now() >= deadline;
    const wouldGuess = frameActions.has(type) && (result.timedOutAhead || (listingFailed && result.frameId !== 0));
    if (result.error) return { error: result.error, metadata: metadata() };
    if (result.frameId !== undefined && (result.frameId === 0 || !listing) &&
        (result.ready || expired) && !wouldGuess) {
      return { ...result, metadata: metadata() };
    }
    if (expired && !result.pending && !listing) {
      if (wouldGuess || (locator && result.timedOutAhead)) {
        const error = listingFailed ? 'Frames could not be listed. Read the page again.' :
          'A frame did not answer in time. Read the page again.';
        return { error, metadata: metadata() };
      }
      return { ...result, metadata: metadata() };
    }

    // Keep one outstanding probe per frame. Faster documents can take another sample on each tick.
    if (!expired && Date.now() >= nextPoll) {
      nextPoll = Date.now() + 100;
      if (!locator && !listing) refreshFrames();
      for (const frame of frames) {
        if (!frame.pending && frame.reply !== frameTimedOut) startProbe(frame);
      }
    }
    const pending = frames.map(frame => frame.pending).filter(Boolean);
    if (listing) pending.push(listing);
    await waitForSelectorUpdate(pending, expired ? Infinity : Math.min(nextPoll, deadline) - Date.now());
  }
}

async function runFrameCommand(router, type, payload) {
  if (type === 'command.getSection' && payload.xpath) delete payload.selector;
  const locator = parseFrameLocator(payload.selector || payload.xpath);
  if (locator) {
    delete payload.selector;
    delete payload.xpath;
    payload[locator.kind] = locator.value;
    payload.index = locator.index ?? payload.index;
  }
  if (payload.selector) {
    const validated = await router.probe(0, 'frame.validateSelector', payload);
    if (validated?.success === false) return failure(validated.error);
  }
  if (type === 'command.getStructure' || type === 'command.queryAll') {
    const frames = locator ? [{ id: locator.frameId, visible: true }] : await renderedFrames(router);
    return collectFrameReads(router, type, payload, frames, locator);
  }

  let frameId = locator?.frameId ?? 0;
  let metadata = {};
  if (payload.selector || payload.xpath) {
    const target = await locateSelector(router, type, payload, locator);
    metadata = target.metadata;
    if (target.error) return { ...failure(target.error), ...metadata };
    if (target.frameId !== undefined) {
      frameId = target.frameId;
      payload.index = target.index;
    } else if (type === 'command.drag') {
      return { ...failure(`Source element not found: ${payload.selector || payload.xpath}`), ...metadata };
    }
  } else if (!locator && (type === 'command.scroll' || (payload.x != null && payload.y != null))) {
    const target = await locatePoint(router, { x: payload.x, y: payload.y });
    if (target.success === false) return target;
    frameId = target.frameId;
    if (type === 'command.scroll') payload.framePoint = target.point;
    else Object.assign(payload, target.point);
  }

  if (type === 'command.drag') {
    const target = parseFrameLocator(payload.targetSelector);
    if (target) {
      if (target.frameId !== frameId) return failure('Drag source and target must be in the same frame');
      payload.dragTarget = { frameLocal: true, [target.kind]: target.value, index: target.index };
    } else if (!payload.targetSelector && payload.targetX != null && payload.targetY != null) {
      const hit = await locatePoint(router, { x: payload.targetX, y: payload.targetY }, frameId === 0);
      if (hit.success === false) return hit;
      if (hit.frameId !== frameId) return failure('Drag source and target must be in the same frame');
      ({ x: payload.targetX, y: payload.targetY } = hit.point);
    }
  }

  if (frameReads.has(type)) {
    const result = await router.probe(frameId, type, payload);
    const unavailable = result === missingReceiver || result === frameTimedOut;
    const error = unavailable && locator && result === missingReceiver ?
      'The locator frame is gone. Read the page again.' : 'The document is unavailable';
    const reply = qualifyLocators(unavailable ? failure(error) : result, frameId);
    if (frameId && type === 'command.getSection' && reply.selector) {
      reply.selector = frameLocator(frameId, payload.xpath ? 'xpath' : 'selector', reply.selector, payload.index);
    }
    return { ...reply, ...metadata, ...frameReadMetadata([result]) };
  }
  const result = type === 'command.click' ? await dispatchClick(router, frameId, payload) :
    await router.send(frameId, type, payload);
  const reply = typeof result === 'symbol' ? failure(locator ? 'The locator frame is gone. Read the page again.' :
    'The action frame is unavailable') : qualifyLocators(result, frameId);
  return { ...reply, ...metadata, ...frameReadMetadata([result]) };
}

// Resolve claims first, retry after navigation, then send exactly one socket result.
async function forwardCommandToTab(message) {
  const deadline = Date.now() + (message.timeout_ms ?? 30_000);
  const { tab, error } = await resolveCommandTab(message);
  let result = failure(error);
  if (tab) {
    const tabId = tab.id;
    let loading = false;
    try {
      await waitForContentScript(tabId, 10, 300);
      loading = readCommands.has(message.type) && !(await waitForTabToSettle(tabId, deadline));
      const frameAware = frameReads.has(message.type) || frameActions.has(message.type);
      result = frameAware ? await runFrameCommand(frameRouter(tabId, deadline), message.type,
        { ...message.payload, frameLocal: true }) :
        await sendToFrame(tabId, 0, message.type, message.payload);
    } catch (error) {
      result = failure(error.message || 'Content script not available');
    }
    if (loading) result = { ...result, loading: true };
  }
  wsManager.send({ type: `${message.type}.result`, session_id: currentSessionId,
    correlation_id: message.id, payload: result });
  return result;
}

/**
 * Notify all tabs
 */
async function notifyAllTabs(message) {
  const tabs = await browser.tabs.query({});
  for (const tab of tabs) {
    try {
      await browser.tabs.sendMessage(tab.id, message, { frameId: 0 });
    } catch (error) {
      // Tab might not have content script loaded
    }
  }
}

/**
 * Notify active tab
 */
async function notifyActiveTab(message) {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  if (tabs.length > 0) {
    try {
      await browser.tabs.sendMessage(tabs[0].id, message, { frameId: 0 });
    } catch (error) {
      console.error('[Co-Browser] Failed to notify active tab:', error);
    }
  }
}

/**
 * Generate UUID
 */
function generateId() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

/**
 * Connect to service
 */
function connect(sessionId = null) {
  const id = sessionId || generateId();
  wsManager.connect(id);
  currentSessionId = id;

  // Track in session manager
  if (!sessionManager.getSession(id)) {
    sessionManager.createSession(id);
  }

  return id;
}

/**
 * Disconnect from service
 */
function disconnect() {
  wsManager.disconnect();
  currentSessionId = null;
}

// Expose functions for popup
window.cobrowser = {
  connect,
  disconnect,
  getSessionId: () => currentSessionId,
  getState: () => wsManager.getState(),
  getControlMode: () => currentSessionId ? sessionManager.getControlMode(currentSessionId) : null,
  setControlMode: (mode) => {
    if (currentSessionId) {
      sessionManager.setControlMode(currentSessionId, mode);
      notifyActiveTab({ type: 'mode.changed', mode });
      return true;
    }
    return false;
  }
};

// Initialize on load
initialize();
