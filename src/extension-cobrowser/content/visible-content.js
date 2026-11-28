/* Read page content for tool replies without returning withheld content. */
(function registerVisibleContent() {
  const excludedTags = new Set(['script', 'style', 'noscript', 'template']);
  const tableContainers = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr']);
  const tableCells = new Set(['td', 'th']);
  const layoutTableRoles = new Set(['presentation', 'none']);
  const isDataTable = table => table && !layoutTableRoles.has(table.getAttribute('role')?.trim().toLowerCase());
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

    text(node, { limit = Infinity, trim = false, formatTables = true } = {}) {
      let remaining = Math.max(0, Math.trunc(limit) || 0);
      if (!node || !remaining) return '';
      const excluded = excludedAncestor(node.ownerElement || node);
      if (excluded) {
        this.omitText(excluded);
        return '';
      }
      const parts = [];
      let length = 0;
      let lastTableDelimiterEnd = 0;
      let needsLineBreak = false;
      const atLineStart = () => /[\r\n][\t ]*$/.test(parts.at(-1) ?? '');
      const push = (text, tableDelimiter = false) => {
        const part = text.slice(0, remaining);
        if (!part) return;
        parts.push(part);
        length += part.length;
        if (tableDelimiter) lastTableDelimiterEnd = length;
        remaining -= part.length;
      };
      const addText = (value, cellSeparator = false) => {
        const text = trim && !parts.length && !cellSeparator ? value.trimStart() : value;
        if (!text) return;
        if (needsLineBreak && parts.length && !atLineStart() && !/^[\t ]*[\r\n]/.test(text)) {
          push('\n');
        }
        needsLineBreak = false;
        if (cellSeparator && remaining < text.length) {
          remaining = 0;
          return;
        }
        push(text, cellSeparator);
      };
      const newCell = () => ({ hasText: false, pendingSpace: false });
      const addCellText = (value, cell) => {
        const normalized = value.replace(/\s+/g, ' ');
        const text = normalized.trim();
        if (text) {
          if (cell.hasText && (cell.pendingSpace || normalized.startsWith(' '))) addText(' ');
          addText(text);
          cell.hasText = true;
        }
        if (normalized) cell.pendingSpace = normalized.endsWith(' ');
      };
      const append = (parent, table, cell) => {
        if (parent.localName === 'table') {
          table = formatTables && isDataTable(parent) ? { rows: 0 } : null;
          cell = null;
        }
        const isRow = table && parent.localName === 'tr';
        const skipIndent = table && tableContainers.has(parent.localName);
        let seenCell = false;
        if (isRow) {
          if (table.rows || (parts.length && !atLineStart())) push('\n', true);
          needsLineBreak = false;
          table.rows += 1;
        }
        for (const child of parent.childNodes) {
          if (!remaining) break;
          if (isExcluded(child)) this.omitText(child);
          else if (child.nodeType === Node.ELEMENT_NODE) {
            const childIsCell = table && tableCells.has(child.localName);
            if (isRow && childIsCell) {
              if (seenCell) addText(' | ', true);
              seenCell = true;
            }
            if (cell && child.localName === 'br') {
              addCellText(' ', cell);
            } else if (remaining) {
              append(child, table, childIsCell ? newCell() : cell);
              if (cell && child.localName === 'table') {
                cell.hasText = false;
                cell.pendingSpace = false;
              }
            }
          } else if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
            if (skipIndent && !child.data.trim()) continue;
            if (cell) addCellText(child.data, cell);
            else addText(child.data);
          }
        }
        if (isRow) needsLineBreak = true;
      };
      if (node.nodeType === Node.ATTRIBUTE_NODE) {
        addText(this.fieldValue(node, node.value));
      } else {
        const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        const tableElement = element?.closest('table');
        const table = formatTables && isDataTable(tableElement) ? { rows: 0 } : null;
        const cellElement = table && element.closest('td, th');
        const cell = cellElement && cellElement.closest('table') === tableElement ? newCell() : null;
        if (node.nodeType === Node.ELEMENT_NODE || node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
          append(node, table, cell);
        } else if (cell) {
          addCellText(node.textContent ?? '', cell);
        } else {
          addText(node.textContent ?? '');
        }
      }
      const text = parts.join('');
      return trim ? text.slice(0, Math.max(text.trimEnd().length, lastTableDelimiterEnd)) : text;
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
