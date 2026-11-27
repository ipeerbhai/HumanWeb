/**
 * Co-Browser Extension - Content Script
 *
 * Main entry point that wires together content script components:
 * - ActionExecutor: Execute browser actions (click, type, scroll, read)
 * - StateCapturer: Capture page state
 * - Overlay: Show mode indicator and action feedback
 */

// Global instances
let actionExecutor = null;
let stateCapturer = null;
let overlay = null;
let isInitialized = false;
const isTopDocument = window === window.top;

/**
 * Initialize content script
 */
function initialize() {
  if (isInitialized) return;

  console.log('[Co-Browser Content] Initializing...');

  isInitialized = true;
  browser.runtime.onMessage.addListener(handleMessage);
  if (!isTopDocument) return;
  stateCapturer = new StateCapturer();
  createOverlay();
  performSecurityCheck();
  setupDOMObserver();
  console.log('[Co-Browser Content] Initialized');
}

/**
 * Create overlay UI elements
 */
function createOverlay() {
  // Remove existing overlay if it exists (prevents duplicates)
  const existingOverlay = document.getElementById('cobrowser-overlay');
  if (existingOverlay) {
    existingOverlay.remove();
  }

  // Create container
  overlay = document.createElement('div');
  overlay.id = 'cobrowser-overlay';
  overlay.innerHTML = `
    <div id="cobrowser-mode-indicator" class="cobrowser-indicator cobrowser-draggable">
      <span class="cobrowser-mode-icon">🤖</span>
      <span class="cobrowser-mode-text">AI</span>
    </div>
    <div id="cobrowser-action-overlay" class="cobrowser-action" style="display: none;">
      <span class="cobrowser-action-text"></span>
    </div>
    <div id="cobrowser-handoff-notification" class="cobrowser-handoff cobrowser-draggable" style="display: none;">
      <div class="cobrowser-handoff-content">
        <div class="cobrowser-handoff-icon">🙋</div>
        <div class="cobrowser-handoff-message"></div>
        <button id="cobrowser-resume-btn" class="cobrowser-btn">Resume Automation</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  // Add resume button handler
  document.getElementById('cobrowser-resume-btn').addEventListener('click', () => {
    browser.runtime.sendMessage({ type: 'handoff.resume' });
    hideHandoffNotification();
  });

  // Make elements draggable
  makeDraggable(document.getElementById('cobrowser-mode-indicator'), 'indicator');
  makeDraggable(document.getElementById('cobrowser-handoff-notification'), 'handoff');
}

/**
 * Make an element draggable
 * @param {Element} element - Element to make draggable
 * @param {string} key - Storage key for position
 */
function makeDraggable(element, key) {
  if (!element) return;

  let isDragging = false;
  let startX, startY, initialX, initialY;

  // Restore saved position
  const savedPos = localStorage.getItem(`cobrowser-pos-${key}`);
  if (savedPos) {
    try {
      const { x, y } = JSON.parse(savedPos);
      element.style.left = `${x}px`;
      element.style.top = `${y}px`;
      element.style.right = 'auto';
      element.style.bottom = 'auto';
      element.style.transform = 'none';
    } catch (e) {
      // Ignore invalid saved position
    }
  }

  element.addEventListener('mousedown', (e) => {
    // Don't drag if clicking on a button (check target and parents)
    if (e.target.closest('button')) return;

    isDragging = true;
    startX = e.clientX;
    startY = e.clientY;

    const rect = element.getBoundingClientRect();
    initialX = rect.left;
    initialY = rect.top;

    element.style.cursor = 'grabbing';
    e.preventDefault();
    e.stopPropagation();
  });

  document.addEventListener('mousemove', (e) => {
    if (!isDragging) return;

    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    let newX = initialX + dx;
    let newY = initialY + dy;

    // Keep within viewport
    const rect = element.getBoundingClientRect();
    newX = Math.max(0, Math.min(newX, window.innerWidth - rect.width));
    newY = Math.max(0, Math.min(newY, window.innerHeight - rect.height));

    element.style.left = `${newX}px`;
    element.style.top = `${newY}px`;
    element.style.right = 'auto';
    element.style.bottom = 'auto';
    element.style.transform = 'none';
  });

  document.addEventListener('mouseup', () => {
    if (!isDragging) return;
    isDragging = false;
    element.style.cursor = '';

    // Save position
    const rect = element.getBoundingClientRect();
    localStorage.setItem(`cobrowser-pos-${key}`, JSON.stringify({
      x: rect.left,
      y: rect.top
    }));
  });
}

/**
 * Handle messages from background script
 */
async function handleMessage(message, sender, sendResponse) {
  console.log('[Co-Browser Content] Received:', message.type);
  try {
    const frame = message.fallbackFrameId === undefined ? window : findSameOriginFrame(window, message.fallbackFrameId);
    if (!frame) return { unavailable_frame: true };
    const doc = frame.document;
    const executor = frame === window ? (actionExecutor ??= new ActionExecutor()) : new ActionExecutor(doc);
    const capturer = frame === window ? (stateCapturer ??= new StateCapturer()) : new StateCapturer(doc);
    const inTopDocument = frame === window.top;
    if (!inTopDocument && capturer.isSensitiveURL(frame.location.href)) {
      return { success: false, error: 'Sensitive frame was skipped', skipped_reason: 'sensitive' };
    }
    switch (message.type) {
      case 'frame.tree':
        return describeFrameTree(frame);
      case 'frame.hiddenChildren':
        return hiddenChildFrames(doc);
      case 'frame.hitTest':
        return hitTestFrame(message.payload, executor);
      case 'frame.validateSelector':
        doc.createDocumentFragment().querySelector(message.payload.selector);
        return { success: true };
      case 'frame.match':
        return executor.findAllElements({ ...message.payload, frameLocal: true, limit: Infinity }).length;
      // Connection events
      case 'connection.established':
        updateModeIndicator('CLAUDE');
        return { success: true };

      case 'connection.lost':
        updateModeIndicator('DISCONNECTED');
        return { success: true };

      // Mode changes
      case 'mode.changed':
        updateModeIndicator(message.mode);
        return { success: true };

      // Commands
      case 'command.navigate':
        // Navigation is handled by the browser, just acknowledge
        return { success: true };

      case 'command.click':
      case 'command.doubleclick':
      case 'command.rightclick':
      case 'command.drag':
      case 'command.type':
      case 'command.scroll': {
        const action = message.type.slice('command.'.length);
        const labels = { click: 'Clicking', doubleclick: 'Double-clicking', rightclick: 'Right-clicking',
          drag: 'Dragging', type: 'Typing', scroll: 'Scrolling' };
        if (inTopDocument) showActionOverlay(`${labels[action]}...`);
        try {
          return await executor.execute(action, message.payload);
        } finally {
          if (inTopDocument) hideActionOverlay();
        }
      }

      case 'command.read':
        return await executor.read(message.payload);

      case 'command.queryAll':
        return await executor.queryAll(message.payload);

      case 'command.screenshot':
        // Screenshot is handled by background script
        return { success: true };

      case 'command.getIdentity':
        return capturer.captureIdentity();

      case 'command.getStructure':
        return capturer.captureStructure();

      case 'command.getSection':
        return capturer.captureSection(message.payload, executor.findElement(message.payload));

      case 'command.getState':
        return capturer.captureState(message.payload || {});

      case 'command.getScreenCoordinates':
        if ([message.payload.selector, message.payload.xpath].some(value => /^@frame\[\d+,(selector|xpath)(,\d+)?\]:/.test(value))) {
          return { success: false, error: 'Native tools cannot target elements inside frames' };
        }
        return await executor.getElementScreenCoordinates(message.payload);

      // Handoff UI
      case 'handoff.show':
        showHandoffNotification(message.reason, message.message);
        updateModeIndicator('HUMAN');
        return { success: true };

      case 'handoff.hide':
        hideHandoffNotification();
        updateModeIndicator('CLAUDE');
        return { success: true };

      // Context menu
      case 'contextmenu.askClaude':
        showCommandModal(message);
        return { success: true };

      default:
        console.warn('[Co-Browser Content] Unknown message type:', message.type);
        return { success: false, error: 'Unknown message type' };
    }
  } catch (error) {
    console.error('[Co-Browser Content] Error handling message:', error);
    return { success: false, error: error.message, ...(error.name === 'SyntaxError' && { invalid_selector: true }) };
  }
}

function findSameOriginFrame(frame, frameId) {
  for (let index = 0; index < frame.length; index++) {
    const child = frame[index];
    try {
      if (!child.document) continue;
      if (browser.runtime.getFrameId(child) === frameId) return child;
      const nested = findSameOriginFrame(child, frameId);
      if (nested) return nested;
    } catch (error) {
      if (error.name !== 'SecurityError') throw error;
    }
  }
  return null;
}

function describeFrameTree(frame) {
  const children = [];
  for (let index = 0; index < frame.length; index++) {
    children.push(describeFrameTree(frame[index]));
  }
  return { id: browser.runtime.getFrameId(frame), children };
}

function hiddenChildFrames(root = document) {
  const hidden = [];
  for (const element of root.querySelectorAll('*')) {
    if (element.shadowRoot) hidden.push(...hiddenChildFrames(element.shadowRoot));
    if (!element.matches('iframe, frame')) continue;
    const { width, height } = element.getBoundingClientRect();
    if (width <= 1 || height <= 1 || element.ownerDocument.defaultView.getComputedStyle(element).visibility !== 'visible') {
      hidden.push(browser.runtime.getFrameId(element));
    }
  }
  return hidden;
}

function hitTestFrame({ x, y }, executor) {
  x ??= executor.win.innerWidth / 2;
  y ??= executor.win.innerHeight / 2;
  const point = { x, y };
  const element = executor.elementAtPoint(x, y);
  if (!element) return { success: false, error: 'No element at the viewport point' };
  if (!element.matches('iframe, frame')) return { point };

  const rect = element.getBoundingClientRect();
  const style = executor.win.getComputedStyle(element);
  const offsetX = element.clientLeft + parseFloat(style.paddingLeft);
  const offsetY = element.clientTop + parseFloat(style.paddingTop);
  const childX = (x - rect.left) * element.offsetWidth / rect.width - offsetX;
  const childY = (y - rect.top) * element.offsetHeight / rect.height - offsetY;
  const width = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const height = element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  if (!(childX >= 0 && childX < width && childY >= 0 && childY < height)) {
    return { success: false, error: 'The viewport point is outside the frame content' };
  }
  return { frameId: browser.runtime.getFrameId(element), point: { x: childX, y: childY } };
}

/**
 * Update mode indicator
 */
function updateModeIndicator(mode) {
  const indicator = document.getElementById('cobrowser-mode-indicator');
  if (!indicator) return;

  const icon = indicator.querySelector('.cobrowser-mode-icon');
  const text = indicator.querySelector('.cobrowser-mode-text');
  if (!icon || !text) return;

  // Clear and set content to prevent any overlapping
  icon.innerHTML = '';
  text.innerHTML = '';

  switch (mode) {
    case 'CLAUDE':
      icon.textContent = '🤖';
      text.textContent = 'AI';
      indicator.className = 'cobrowser-indicator cobrowser-draggable cobrowser-mode-claude';
      break;
    case 'HUMAN':
      icon.textContent = '👤';
      text.textContent = 'YOU';
      indicator.className = 'cobrowser-indicator cobrowser-draggable cobrowser-mode-human';
      break;
    case 'SHARED':
      icon.textContent = '🤝';
      text.textContent = 'BOTH';
      indicator.className = 'cobrowser-indicator cobrowser-draggable cobrowser-mode-shared';
      break;
    case 'DISCONNECTED':
      icon.textContent = '⚡';
      text.textContent = 'OFF';
      indicator.className = 'cobrowser-indicator cobrowser-draggable cobrowser-mode-disconnected';
      break;
  }
}

/**
 * Show action overlay
 */
function showActionOverlay(text) {
  const overlay = document.getElementById('cobrowser-action-overlay');
  if (!overlay) return;  // Guard clause - exit early if overlay doesn't exist
  const textEl = overlay.querySelector('.cobrowser-action-text');
  if (textEl) {
    textEl.textContent = text;
    overlay.style.display = 'flex';
  }
}

/**
 * Hide action overlay
 */
function hideActionOverlay() {
  const overlay = document.getElementById('cobrowser-action-overlay');
  if (overlay) {
    overlay.style.display = 'none';
  }
}

/**
 * Show handoff notification
 */
function showHandoffNotification(reason, message) {
  const notification = document.getElementById('cobrowser-handoff-notification');
  const messageEl = notification.querySelector('.cobrowser-handoff-message');

  if (notification && messageEl) {
    messageEl.textContent = message || `Claude needs your help: ${reason}`;
    notification.style.display = 'flex';
  }
}

/**
 * Hide handoff notification
 */
function hideHandoffNotification() {
  const notification = document.getElementById('cobrowser-handoff-notification');
  if (notification) {
    notification.style.display = 'none';
  }
}

/**
 * Show command modal for context menu
 */
function showCommandModal(context) {
  // Remove existing modal to ensure clean state with event listeners
  let existingModal = document.getElementById('cobrowser-command-modal');
  if (existingModal) {
    existingModal.remove();
  }

  // Create fresh modal
  const modal = document.createElement('div');
  modal.id = 'cobrowser-command-modal';
  modal.className = 'cobrowser-modal';
  modal.innerHTML = `
    <div class="cobrowser-modal-content">
      <div class="cobrowser-modal-header">
        <span>Ask Claude</span>
        <button class="cobrowser-modal-close">&times;</button>
      </div>
      <div class="cobrowser-modal-body">
        <textarea id="cobrowser-command-input" placeholder="What would you like Claude to do?"></textarea>
        <div class="cobrowser-modal-context"></div>
      </div>
      <div class="cobrowser-modal-footer">
        <button id="cobrowser-command-submit" class="cobrowser-btn cobrowser-btn-primary">Send</button>
        <button id="cobrowser-command-cancel" class="cobrowser-btn">Cancel</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  // Add event listeners
  modal.querySelector('.cobrowser-modal-close').addEventListener('click', () => {
    modal.style.display = 'none';
  });
  modal.querySelector('#cobrowser-command-cancel').addEventListener('click', () => {
    modal.style.display = 'none';
  });
  modal.querySelector('#cobrowser-command-submit').addEventListener('click', () => {
    const input = document.getElementById('cobrowser-command-input');
    if (input.value.trim()) {
      browser.runtime.sendMessage({
        type: 'command.natural',
        text: input.value,
        context: {
          url: window.location.href,
          title: document.title,
          selection: context.selectionText
        }
      });
      modal.style.display = 'none';
      input.value = '';
    }
  });

  // Update context display
  const contextEl = modal.querySelector('.cobrowser-modal-context');
  if (context.selectionText) {
    contextEl.textContent = `Selected: "${context.selectionText.substring(0, 100)}..."`;
  } else {
    contextEl.textContent = `Page: ${document.title}`;
  }

  modal.style.display = 'flex';
  document.getElementById('cobrowser-command-input').focus();
}

/**
 * Perform initial security check
 */
function performSecurityCheck() {
  const security = stateCapturer.getSecurityInfo();

  if (security.hasCaptcha || security.hasCloudflareChallenge) {
    browser.runtime.sendMessage({
      type: 'security.detected',
      hasCaptcha: security.hasCaptcha,
      captchaType: security.captchaType,
      hasCloudflareChallenge: security.hasCloudflareChallenge
    });
  }

  if (security.isLoginPage || stateCapturer.isSensitiveURL(window.location.href)) {
    browser.runtime.sendMessage({
      type: 'security.detected',
      isLoginPage: security.isLoginPage,
      isSensitiveURL: true
    });
  }
}

/**
 * Set up DOM observer for dynamic content
 */
function setupDOMObserver() {
  const observer = new MutationObserver((mutations) => {
    // Check for dynamically added CAPTCHAs
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (node.classList?.contains('g-recaptcha') ||
              node.classList?.contains('h-captcha') ||
              node.id === 'cf-wrapper') {
            browser.runtime.sendMessage({
              type: 'security.detected',
              hasCaptcha: true,
              captchaType: node.classList.contains('h-captcha') ? 'hcaptcha' : 'recaptcha'
            });
          }
        }
      }
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true
  });
}

// Initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initialize);
} else {
  initialize();
}
