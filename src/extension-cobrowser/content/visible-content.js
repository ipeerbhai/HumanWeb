/* Read page content for tool replies without returning withheld content. */
(function registerVisibleContent() {
  const excludedTags = new Set(['script', 'style', 'noscript', 'template']);
  const tableContainers = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr']);
  const tableCells = new Set(['td', 'th']);
  const isExcluded = node => excludedTags.has(node.localName);
  const isWithheldField = node => node?.localName === 'input' &&
    (node.type === 'hidden' || node.type === 'password');
  const isProtectedValue = (node, name) => name === 'srcdoc' ? node?.localName === 'iframe' :
    (name === 'value' || name === 'defaultvalue') && isWithheldField(node);

  function excludedAncestor(node) {
    for (let parent = node; parent; parent = parent.parentElement) {
      if (isExcluded(parent)) return parent;
    }
    return null;
  }

  class Reader {
    constructor({ reportExcludedText = true } = {}) {
      this.reportExcludedText = reportExcludedText;
      this.withheld = false;
    }

    reply(data) {
      return this.withheld ? { ...data, withheld: true } : data;
    }

    omitText(node) {
      if (this.reportExcludedText && (node.content?.textContent || node.textContent)) {
        this.withheld = true;
      }
    }

    text(node, { limit = Infinity, trim = false } = {}) {
      let remaining = Math.max(0, Math.trunc(limit) || 0);
      if (!node || !remaining) return '';
      const excluded = excludedAncestor(node.ownerElement || node);
      if (excluded) {
        this.omitText(excluded);
        return '';
      }
      const parts = [];
      let rowBreak = '';
      let endsWithCellSeparator = false;
      const singleLine = text => text.replace(/[\r\n\f\v\u0085\u2028\u2029]+/g, ' ');
      const push = text => {
        const part = text.slice(0, remaining);
        if (part) parts.push(part);
        remaining -= part.length;
      };
      const addText = (value, cellSeparator = false) => {
        const text = trim && !parts.length && !cellSeparator ? value.trimStart() : value;
        if (!text) return;
        if (rowBreak && parts.length && !/[\r\n][\t ]*$/.test(parts.at(-1)) && !/^[\t ]*[\r\n]/.test(text)) {
          push(rowBreak);
        }
        rowBreak = '';
        push(text);
        endsWithCellSeparator = cellSeparator;
      };
      const append = (parent, inCell) => {
        const isRow = parent.localName === 'tr';
        const skipIndent = tableContainers.has(parent.localName);
        const lineBreak = inCell ? ' ' : '\n';
        let seenCell = false;
        if (isRow) rowBreak ||= lineBreak;
        for (const child of parent.childNodes) {
          if (!remaining) break;
          if (isExcluded(child)) this.omitText(child);
          else if (child.nodeType === Node.ELEMENT_NODE) {
            const isCell = tableCells.has(child.localName);
            if (isRow && isCell) {
              if (seenCell) addText(inCell ? ' ' : ' | ', true);
              seenCell = true;
            }
            if (inCell && child.localName === 'br') addText(' ');
            else if (remaining) append(child, inCell || isCell);
          } else if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
            if (skipIndent && !child.data.trim()) continue;
            addText(inCell ? singleLine(child.data) : child.data);
          }
        }
        if (isRow) rowBreak = lineBreak;
      };
      if (node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
        append(node, Boolean(node.closest?.('td, th')));
      } else if (node.nodeType === Node.ATTRIBUTE_NODE) {
        addText(this.fieldValue(node, node.value));
      } else {
        const text = node.textContent ?? '';
        addText(node.parentElement?.closest('td, th') ? singleLine(text) : text);
      }
      const text = parts.join('');
      return trim && !endsWithCellSeparator ? text.trimEnd() : text;
    }

    fieldValue(node, value = node.value, { name = 'value', additionallyWithheld = false } = {}) {
      const field = node.ownerElement || node;
      const property = node.ownerElement ? node.localName : name;
      if (value == null || value === '' || (!additionallyWithheld && !isProtectedValue(field, property))) return value;
      this.withheld = true;
      return '[REDACTED]';
    }

    attribute(node, name) {
      return this.fieldValue(node, node.getAttribute(name), { name: name.toLowerCase() });
    }

    optionText(option) {
      return this.text(option).replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '');
    }

    property(node, name, readRaw, additionallyWithheld = false) {
      const key = name.toLowerCase();
      switch (key) {
        case 'text':
        case 'data':
        case 'nodevalue':
        case 'wholetext':
          if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.ATTRIBUTE_NODE &&
              !excludedAncestor(node)) return readRaw();
          return this.text(node);
        case 'textcontent':
        case 'innertext':
        case 'outertext':
          return this.text(node);
        case 'innerhtml':
          return this.markup(node);
        case 'outerhtml':
          return this.markup(node, { outer: true });
        case 'value':
        case 'defaultvalue':
          return this.fieldValue(node, readRaw(), { name: key, additionallyWithheld });
        case 'srcdoc':
          return this.fieldValue(node, readRaw(), { name: key });
        default:
          return readRaw();
      }
    }

    markup(node, { outer = false, stripExcludedElements = false, eventAttributes = [] } = {}) {
      const excluded = excludedAncestor(node.ownerElement || node);
      if (excluded && excluded !== node) {
        this.omitText(excluded);
        return '';
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return undefined;
      const clone = node.cloneNode(true);
      const excludedElements = excluded ? [clone] : clone.querySelectorAll('script, style, noscript, template');
      for (const element of excludedElements) {
        const contents = element.content || element;
        if (this.reportExcludedText && contents.hasChildNodes()) this.withheld = true;
        if (stripExcludedElements && element !== clone) element.remove();
        else contents.replaceChildren();
      }
      const descendants = clone.querySelectorAll(eventAttributes.length ? '*' : 'input, iframe');
      for (const element of [clone, ...descendants]) {
        for (const attribute of eventAttributes) element.removeAttribute(attribute);
        if (outer || element !== clone) {
          for (const name of ['value', 'srcdoc']) {
            const value = element.getAttribute(name);
            const filtered = this.fieldValue(element, value, { name });
            if (filtered !== value) element.setAttribute(name, filtered);
          }
        }
      }
      return outer ? clone.outerHTML : clone.innerHTML;
    }
  }

  globalThis.CoBrowserContentReader = Reader;
})();
