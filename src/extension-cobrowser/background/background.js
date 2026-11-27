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

// Clean up claims when a tab is closed
browser.tabs.onRemoved.addListener((tabId) => {
  _tabClaims.delete(tabId);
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

/**
 * Handle tab.new command — open a new browser tab
 */
async function handleTabNew(message) {
  const url = message.payload?.url || null;
  try {
    const createProps = (url && url.length > 0) ? { url } : {};
    const tab = await browser.tabs.create(createProps);
    // If URL was requested but create returned about:blank, navigate explicitly
    if (url && url.length > 0 && (!tab.url || tab.url === 'about:blank')) {
      await browser.tabs.update(tab.id, { url });
    }
    wsManager.send({
      type: 'tab.new.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: true, tab_id: tab.id, url: tab.url }
    });
  } catch (error) {
    wsManager.send({
      type: 'tab.new.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: error.message }
    });
  }
}

/**
 * Handle tab.close command — close a browser tab
 */
async function handleTabClose(message) {
  const tabId = message.payload?.tab_id;
  if (!tabId) {
    wsManager.send({
      type: 'tab.close.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: 'tab_id is required' }
    });
    return;
  }
  try {
    await browser.tabs.remove(tabId);
    _tabClaims.delete(tabId);
    wsManager.send({
      type: 'tab.close.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: true }
    });
  } catch (error) {
    wsManager.send({
      type: 'tab.close.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: error.message }
    });
  }
}

/**
 * Handle tab.claim command — claim exclusive access to a tab
 */
async function handleTabClaim(message) {
  const tabId = message.payload?.tab_id;
  const agentId = message.payload?.agent_id;

  if (!tabId) {
    wsManager.send({
      type: 'tab.claim.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: 'tab_id is required' }
    });
    return;
  }

  const existingClaim = _tabClaims.get(tabId);
  if (existingClaim && existingClaim !== agentId) {
    wsManager.send({
      type: 'tab.claim.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: {
        success: false,
        error: `Tab claimed by agent ${existingClaim}, use cobrowser_tab_list to find available tabs`
      }
    });
    return;
  }

  _tabClaims.set(tabId, agentId || 'unknown');
  wsManager.send({
    type: 'tab.claim.result',
    session_id: currentSessionId,
    correlation_id: message.id,
    payload: { success: true, tab_id: tabId, agent_id: agentId }
  });
}

/**
 * Handle tab.release command — release exclusive claim on a tab
 */
async function handleTabRelease(message) {
  const tabId = message.payload?.tab_id;
  if (!tabId) {
    wsManager.send({
      type: 'tab.release.result',
      session_id: currentSessionId,
      correlation_id: message.id,
      payload: { success: false, error: 'tab_id is required' }
    });
    return;
  }
  _tabClaims.delete(tabId);
  wsManager.send({
    type: 'tab.release.result',
    session_id: currentSessionId,
    correlation_id: message.id,
    payload: { success: true }
  });
}

/**
 * Resolve the tab ID to route a command to.
 * If tab_id is specified in the message payload, use it.
 * Otherwise fall back to the active tab (backwards compatible).
 * Returns { tabId, error } — error is set if the tab is claimed by a different agent.
 */
async function resolveCommandTab(message) {
  const requestedTabId = message.payload?.tab_id;
  const agentId = message.payload?.agent_id || null;

  if (requestedTabId != null) {
    // Check claim
    const claimHolder = _tabClaims.get(requestedTabId);
    if (claimHolder && claimHolder !== agentId) {
      return {
        tabId: null,
        error: `Tab claimed by agent ${claimHolder}, use cobrowser_tab_list to find available tabs`
      };
    }
    return { tabId: requestedTabId, error: null };
  }

  // Fall back to active tab
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  if (tabs.length === 0) {
    return { tabId: null, error: 'No active tab' };
  }
  return { tabId: tabs[0].id, error: null };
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
        await handleTabRelease(message);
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
      await browser.tabs.sendMessage(tabId, { type: 'command.navigate' }, { frameId: 0 });
      return; // Content script responded — it's ready
    } catch (e) {
      if (attempt < maxRetries - 1) {
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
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
    const { tabId, error: tabError } = await resolveCommandTab(message);
    if (!tabId) {
      wsManager.send({
        type: 'command.navigate.result',
        session_id: currentSessionId,
        correlation_id: message.id,
        payload: { success: false, error: tabError || 'No active tab' }
      });
      return { success: false, error: tabError || 'No active tab' };
    }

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
    const { tabId, error: tabError } = await resolveCommandTab(message);
    if (tabError) throw new Error(tabError);

    const { windowId } = await browser.tabs.get(tabId);
    const [visibleTab] = await browser.tabs.query({ windowId, active: true });
    if (!visibleTab) throw new Error('No active tab');

    const zoom = await browser.tabs.getZoom(visibleTab.id);
    let viewport;
    try {
      [viewport] = await browser.tabs.executeScript(visibleTab.id, {
        frameId: 0,
        code: '({ width: window.innerWidth, height: window.innerHeight })'
      });
    } catch (error) {
      console.debug('[Co-Browser] Using tab dimensions for screenshot:', error.message);
    }
    // Tab dimensions are in unzoomed CSS pixels, including on pages that refuse script injection.
    viewport ??= { width: Math.round(visibleTab.width / zoom), height: Math.round(visibleTab.height / zoom) };
    if (!(viewport.width > 0 && viewport.height > 0)) {
      throw new Error('Could not measure the visible tab viewport');
    }

    const capture = async (scale) => {
      const url = await browser.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 60, scale });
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
    const captureSide = Math.max(cssSide * zoom, visibleTab.width, visibleTab.height);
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
const frameActions = new Set(['command.click', 'command.doubleclick', 'command.rightclick', 'command.drag',
  'command.type', 'command.scroll']);
const failure = error => ({ success: false, error });
const pause = delay => new Promise(resolve => setTimeout(resolve, delay));

function sendToFrame(tabId, frameId, type, payload) {
  return browser.tabs.sendMessage(tabId, { type, payload }, { frameId });
}

function frameRouter(tabId, deadline) {
  const parents = new Map();
  let treeRequest;

  function refreshTree() {
    treeRequest = probe(0, 'frame.tree').then(tree => {
      parents.clear();
      function recordParents({ id, children }) {
        for (const child of children) {
          parents.set(child.id, id);
          recordParents(child);
        }
      }
      if (tree?.children) recordParents(tree);
      return tree?.children ? tree : null;
    });
    return treeRequest;
  }

  async function send(frameId, type, payload, expiresAt = deadline) {
    if (Date.now() >= expiresAt) return null;
    try {
      return await sendToFrame(tabId, frameId, type, payload);
    } catch (error) {
      if (frameId === 0 || !error.message?.includes('Could not establish connection')) throw error;
    }
    await (treeRequest || refreshTree());
    // A missing receiver can use a same-origin ancestor's DOM access. A timed-out action is never retried.
    for (let parent = parents.get(frameId); parent !== undefined; parent = parents.get(parent)) {
      if (Date.now() >= expiresAt) return null;
      try {
        const reply = await browser.tabs.sendMessage(tabId, { type, payload, fallbackFrameId: frameId }, { frameId: parent });
        return reply?.unavailable_frame ? null : reply;
      } catch (error) {
        if (!error.message?.includes('Could not establish connection')) throw error;
      }
    }
    return null;
  }

  async function probe(frameId, type, payload) {
    const expiresAt = frameId === 0 ? deadline : Math.min(deadline, Date.now() + 5000);
    let timer;
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, expiresAt - Date.now())); });
      return await Promise.race([send(frameId, type, payload, expiresAt), timeout]) ?? null;
    } catch (error) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return { send, probe, refreshTree };
}

async function renderedFrames(router) {
  const tree = await router.refreshTree();
  if (!tree) return null;
  const frameIds = [];
  async function visit({ id, children }) {
    if (id < 0) return;
    frameIds.push(id);
    if (!children.length) return;
    const hidden = await router.probe(id, 'frame.hiddenChildren');
    const visible = children.filter(child => !Array.isArray(hidden) || !hidden.includes(child.id));
    await Promise.all(visible.map(visit));
  }
  await visit(tree);
  return frameIds.sort((a, b) => a - b);
}

async function locatePoint(router, point) {
  let frameId = 0;
  while (frameId >= 0) {
    const hit = await router.probe(frameId, 'frame.hitTest', point);
    if (!hit) break;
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

function qualifyLocators(result, frameId) {
  if (frameId === 0) return result;
  const keys = ['landmarks', 'headings', 'actions', 'repeated_regions', 'inputs', 'buttons', 'links', 'suggestions'];
  for (const key of keys) {
    for (const row of result[key] || []) {
      if (row.selector) row.selector = frameLocator(frameId, 'selector', row.selector);
      if (row.item_selector) row.item_selector = frameLocator(frameId, 'selector', row.item_selector);
      if (row.xpath) row.xpath = frameLocator(frameId, 'xpath', row.xpath);
    }
  }
  return result;
}

function frameReadMetadata(replies, listingFailed = false) {
  const sensitive = replies.filter(reply => reply?.skipped_reason === 'sensitive').length;
  const skipped = replies.filter(reply => reply === null).length + sensitive;
  return {
    ...(skipped && { skipped_frames: skipped }),
    ...(sensitive && { skipped_frame_reasons: { sensitive } }),
    ...(listingFailed && { frame_listing_error: 'Frames could not be listed' })
  };
}

async function collectFrameReads(router, type, payload, listed, locator) {
  const frameIds = listed ?? [0];
  const replies = await Promise.all(frameIds.map(id => router.probe(id, type, payload)));
  const frames = replies.flatMap((reply, i) => reply && reply.success !== false ? [[frameIds[i], reply]] : []);
  let combined = replies.find(Boolean) || failure(locator ? 'The locator frame is gone. Read the page again.' :
    'No document was available to read');
  if (frames.length && type === 'command.getStructure') {
    combined = { landmarks: [], headings: [], actions: [], repeated_regions: [], counts: {}, scroll_pages: 1 };
    for (const [id, reply] of frames) {
      qualifyLocators(reply, id);
      for (const key of ['landmarks', 'headings', 'actions', 'repeated_regions']) combined[key].push(...reply[key]);
      for (const [key, value] of Object.entries(reply.counts)) combined.counts[key] = (combined.counts[key] || 0) + value;
      combined.scroll_pages = Math.max(combined.scroll_pages, reply.scroll_pages);
    }
  } else if (frames.length) {
    const elements = [];
    let total = 0;
    let iframeScoped = 0;
    const kind = payload.selector ? 'selector' : 'xpath';
    for (const [id, reply] of frames) {
      for (const row of reply.elements.slice(0, (payload.limit || 50) - elements.length)) {
        const element = { ...row, index: total + row.index };
        if (id) {
          const exact = frameLocator(id, kind, payload[kind], row.index);
          element.selector = row.selector ? frameLocator(id, 'selector', row.selector) : exact;
          element.xpath = row.xpath ? frameLocator(id, 'xpath', row.xpath) : exact;
          element.iframe = true;
          iframeScoped++;
        }
        elements.push(element);
      }
      total += reply.total;
    }
    combined = { success: true, count: elements.length, elements, total, iframe_scoped: iframeScoped };
  }
  return { ...combined, ...frameReadMetadata(replies, listed === null) };
}

async function locateSelector(router, type, payload, locator) {
  const waitForElement = type !== 'command.getSection' && !(type === 'command.read' && payload.property === 'html');
  const deadline = Date.now() + (waitForElement ? 3000 : 0);
  do {
    const listed = locator ? [locator.frameId] : await renderedFrames(router);
    const frames = listed ?? [0];
    const counts = await Promise.all(frames.map(id => router.probe(id, 'frame.match', payload)));
    const metadata = frameReadMetadata(counts, listed === null);
    const invalid = counts.find(result => result?.invalid_selector);
    if (invalid) return { error: invalid.error, metadata };
    const unanswered = counts.findIndex(count => typeof count !== 'number');
    if (locator && unanswered !== -1) {
      return { error: counts[unanswered]?.error || 'The locator frame is gone. Read the page again.', metadata };
    }
    if (frameActions.has(type) && (unanswered !== -1 || listed === null)) {
      const error = listed === null ? 'Frames could not be listed. Read the page again.' :
        'A frame did not answer. Read the page again.';
      return { error, metadata };
    }
    let index = payload.index ?? 0;
    for (let i = 0; i < frames.length; i++) {
      const count = typeof counts[i] === 'number' ? counts[i] : 0;
      if (index >= 0 && index < count) return { frameId: frames[i], index, metadata };
      index -= count;
    }
    if (Date.now() >= deadline) return { metadata };
    await pause(100);
  } while (true);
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
    const ids = locator ? [locator.frameId] : await renderedFrames(router);
    return collectFrameReads(router, type, payload, ids, locator);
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
    } else if (payload.targetX != null && payload.targetY != null) {
      const hit = await locatePoint(router, { x: payload.targetX, y: payload.targetY });
      if (hit.success === false) return hit;
      if (hit.frameId !== frameId) return failure('Drag source and target must be in the same frame');
      ({ x: payload.targetX, y: payload.targetY } = hit.point);
    } else if (payload.targetSelector) {
      payload.dragTarget = { frameLocal: true, selector: payload.targetSelector };
    }
  }

  if (frameReads.has(type)) {
    const result = await router.probe(frameId, type, payload);
    if (!result && locator) return { ...failure('The locator frame is gone. Read the page again.'), ...frameReadMetadata([result]) };
    const reply = qualifyLocators(result || failure('The document is unavailable'), frameId);
    if (frameId && type === 'command.getSection' && reply.selector) {
      reply.selector = frameLocator(frameId, payload.xpath ? 'xpath' : 'selector', reply.selector, payload.index);
    }
    return { ...reply, ...metadata, ...frameReadMetadata([result]) };
  }
  try {
    const result = await router.send(frameId, type, payload);
    if (result) return { ...result, ...frameReadMetadata([result]) };
  } catch (error) {
    console.warn('[Co-Browser] Could not reach the action frame:', error.message);
  }
  return failure(locator ? 'The locator frame is gone. Read the page again.' : 'The action frame is unavailable');
}

// Resolve claims first, retry after navigation, then send exactly one socket result.
async function forwardCommandToTab(message) {
  const deadline = Date.now() + (message.timeout_ms ?? 30_000);
  const { tabId, error } = await resolveCommandTab(message);
  let result = failure(error || 'No active tab');
  if (tabId) {
    try {
      await waitForContentScript(tabId);
      const frameAware = frameReads.has(message.type) || frameActions.has(message.type);
      result = frameAware ? await runFrameCommand(frameRouter(tabId, deadline), message.type,
        { ...message.payload, frameLocal: true }) :
        await sendToFrame(tabId, 0, message.type, message.payload);
    } catch (error) {
      result = failure(error.message || 'Content script not available');
    }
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
