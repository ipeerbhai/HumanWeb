/* Read page content for tool replies without returning withheld content. */
(function registerVisibleContent() {
  const excludedTags = new Set(['script', 'style', 'noscript', 'template']);
  const isExcluded = node => excludedTags.has(node.localName);
  const isWithheldField = node => node?.localName === 'input' &&
    (node.type === 'hidden' || node.type === 'password');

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

    text(node) {
      if (!node) return '';
      const excluded = excludedAncestor(node.ownerElement || node);
      if (excluded) {
        this.omitText(excluded);
        return '';
      }
      if (node.nodeType === Node.ATTRIBUTE_NODE) {
        return node.localName === 'value' ? this.fieldValue(node.ownerElement, node.value) : node.value;
      }
      if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
        return node.textContent ?? '';
      }

      const parts = [];
      const append = parent => {
        for (const child of parent.childNodes) {
          if (isExcluded(child)) this.omitText(child);
          else if (child.nodeType === Node.ELEMENT_NODE) append(child);
          else if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE) {
            parts.push(child.data);
          }
        }
      };
      append(node);
      return parts.join('');
    }

    fieldValue(node, value = node.value, additionallyWithheld = false) {
      const field = node.nodeType === Node.ATTRIBUTE_NODE && node.localName === 'value' ? node.ownerElement : node;
      if (!isWithheldField(field) && !additionallyWithheld) return value;
      if (value != null && value !== '') this.withheld = true;
      return '[REDACTED]';
    }

    optionText(option) {
      return this.text(option).replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '');
    }

    property(node, name, readRaw, additionallyWithheld = false) {
      switch (name.toLowerCase()) {
        case 'text':
        case 'data':
        case 'nodevalue':
        case 'wholetext':
          return excludedAncestor(node.ownerElement || node) || node.nodeType === Node.ATTRIBUTE_NODE ?
            this.text(node) : readRaw();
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
          return this.fieldValue(node, readRaw(), additionallyWithheld);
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
      const descendants = clone.querySelectorAll(eventAttributes.length ? '*' : 'input');
      for (const element of [clone, ...descendants]) {
        for (const attribute of eventAttributes) element.removeAttribute(attribute);
        if (isWithheldField(element) && element.hasAttribute('value')) {
          if (outer || element !== clone) this.withheld = true;
          element.removeAttribute('value');
        }
      }
      return outer ? clone.outerHTML : clone.innerHTML;
    }
  }

  globalThis.CoBrowserContentReader = Reader;
})();
