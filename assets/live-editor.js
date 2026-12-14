/**
 * WP Lite UI — Live Editor
 *
 * Botão flutuante de lápis, seleção de elementos com destaque azul e painel
 * para editar o HTML. As alterações são guardadas via admin-ajax.php e
 * reaplicadas na página pelo live-editor-runtime.js.
 */
(function () {
    'use strict';

    var CFG = window.WN_LE;
    if (!CFG || !CFG.canEdit || window.__wnLeBooted) {
        return;
    }
    window.__wnLeBooted = true;

    var S = CFG.strings || {};

    var state = {
        active: false,
        panelOpen: false,
        selected: null,
        parent: null,
        anchor: null,
        baselineNodes: [],
        currentNodes: [],
        currentEl: null,
        originalHTML: '',
        originalHash: '',
        selector: '',
        currentPatch: null,
        dirty: false,
        saving: false,
        hovering: null,
        lastFocus: null,
        previewTimer: 0,
        revertArmed: 0,
        panelHideTimer: 0,
        revealTimer: 0,
        revealed: [],
        tab: 'content',
        altChange: null,
        searchTimer: 0,
        postBinding: null,
        postChanges: {},
        postOrig: new Map(),
        postCache: {},
        monaco: null,
        syncingMonaco: false,
        typeCache: {},
        resolved: new WeakMap(),
        resolvedLists: new WeakMap(),
        list: null,
        listType: null,
        pendingOrder: null,
        refreshAfterSave: false,
        style: null
    };

    var ui = {};

    /* ── Utilidades ─────────────────────────────────────────────────── */

    function ready(fn) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', fn);
        } else {
            fn();
        }
    }

    function hash(str) {
        var h = 0x811c9dc5;
        for (var i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        return h.toString(16);
    }

    function firstElement(nodes) {
        for (var i = 0; i < nodes.length; i++) {
            if (nodes[i].nodeType === 1) {
                return nodes[i];
            }
        }
        return null;
    }

    function parseFragment(html) {
        var template = document.createElement('template');
        template.innerHTML = html || '';
        return template.content;
    }

    function isVisible(el) {
        if (!el || el.nodeType !== 1) {
            return false;
        }
        var style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
            return false;
        }
        var rect = el.getBoundingClientRect();
        return rect.width >= 2 && rect.height >= 2;
    }

    function isEditable(el) {
        if (!el || el.nodeType !== 1) {
            return false;
        }
        if (isOwnUI(el)) {
            return false;
        }
        if (el === document.documentElement || el === document.body) {
            return false;
        }

        var tag = el.tagName.toUpperCase();
        if (['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'BR', 'HEAD', 'HTML'].indexOf(tag) !== -1) {
            return false;
        }

        // O SVG raiz pode ser editado; os elementos internos são ignorados
        // para não perder o namespace ao substituir o HTML.
        if (el.ownerSVGElement) {
            return false;
        }

        return isVisible(el);
    }

    function cssId(id) {
        return /^[A-Za-z][A-Za-z0-9_-]*$/.test(id);
    }

    function buildSelector(el, useIds) {
        var parts = [];
        var node = el;

        while (node && node.nodeType === 1 && node !== document.body) {
            if (useIds && node.id && cssId(node.id) && document.querySelectorAll('#' + node.id).length === 1) {
                parts.unshift('#' + node.id);
                break;
            }

            var tag = node.tagName.toLowerCase();
            var index = 1;
            var sibling = node;
            while ((sibling = sibling.previousElementSibling)) {
                if (sibling.tagName === node.tagName) {
                    index++;
                }
            }
            parts.unshift(tag + ':nth-of-type(' + index + ')');
            node = node.parentElement;
        }

        if (!parts.length) {
            return '';
        }

        return 'body > ' + parts.join(' > ');
    }

    function selectorFor(el) {
        var withIds = buildSelector(el, true);
        if (withIds) {
            try {
                if (document.querySelector(withIds) === el) {
                    return withIds;
                }
            } catch (e) {
                // ignora e usa o caminho por posição
            }
        }

        var byPosition = buildSelector(el, false);
        try {
            if (byPosition && document.querySelector(byPosition) === el) {
                return byPosition;
            }
        } catch (e2) {
            // ignora
        }

        return byPosition || withIds;
    }

    function shortName(el) {
        var label = el.tagName.toLowerCase();
        if (el.id) {
            return label + '#' + el.id;
        }
        var classes = el.classList ? Array.prototype.filter.call(el.classList, function (c) {
            return c.indexOf('wn-le-') !== 0;
        }) : [];
        return classes.length ? label + '.' + classes[0] : label;
    }

    function labelFor(el) {
        var label = shortName(el);
        var rect = el.getBoundingClientRect();
        return label + '  ·  ' + Math.round(rect.width) + '×' + Math.round(rect.height);
    }

    function findPatchById(id) {
        for (var i = 0; i < CFG.patches.length; i++) {
            if (String(CFG.patches[i].id) === String(id)) {
                return CFG.patches[i];
            }
        }
        return null;
    }

    function findPatchBySelector(selector) {
        // Uma edição desta página sobrepõe-se à do modelo para o mesmo elemento.
        var found = null;
        for (var i = 0; i < CFG.patches.length; i++) {
            if (CFG.patches[i].selector === selector) {
                if ((CFG.patches[i].scope || 'page') === 'page') {
                    return CFG.patches[i];
                }
                found = found || CFG.patches[i];
            }
        }
        return found;
    }

    /* ── Âmbito: só esta página ou todos os singles do tipo ─────────── */

    /** Motivo para não permitir aplicar ao modelo (o bloco contém dados do próprio post). */
    function templateUnsafeReason(node) {
        if (!node || node.nodeType !== 1) {
            return '';
        }
        var bound = '[data-wn-field]';
        for (var i = 0; i < AUTO_FIELDS.length; i++) {
            bound += ', ' + AUTO_FIELDS[i][1];
        }
        try {
            if (node.matches(bound) || node.querySelector(bound)) {
                return 'Este bloco contém o título, o resumo ou a imagem do post, que mudam em cada single.';
            }
        } catch (e) { /* seletor inválido: ignora */ }

        var title = CFG.template && CFG.template.title ? CFG.template.title.trim() : '';
        if (title.length > 3 && (node.textContent || '').indexOf(title) !== -1) {
            return 'Este bloco contém o título deste post («' + title + '»), que muda em cada single.';
        }
        return '';
    }

    function renderSaveScope() {
        var box = ui.scope;
        if (!box) {
            return;
        }
        box.innerHTML = '';
        var tpl = CFG.template;
        if (!tpl || !state.selected || (state.postBinding && state.postBinding.field) || (state.list && state.list.el === state.selected)) {
            box.hidden = true;
            return;
        }
        box.hidden = false;

        var reason = templateUnsafeReason(state.currentEl || state.selected);
        if (reason && state.scope === 'type' && state.scopeOrig !== 'type') {
            state.scope = 'page';
        }

        var label = document.createElement('span');
        label.className = 'wn-le-scope-label';
        label.textContent = 'Aplicar a';
        box.appendChild(label);

        var seg = document.createElement('div');
        seg.className = 'wn-le-scope-seg';
        seg.setAttribute('role', 'radiogroup');
        [['page', 'Só esta página'], ['type', 'Todos os singles de ' + tpl.label]].forEach(function (opt) {
            var b = document.createElement('button');
            b.type = 'button';
            b.className = 'wn-le-scope-opt' + (state.scope === opt[0] ? ' is-active' : '');
            b.setAttribute('role', 'radio');
            b.setAttribute('aria-checked', state.scope === opt[0] ? 'true' : 'false');
            b.textContent = opt[1];
            if (opt[0] === 'type' && reason) {
                b.disabled = true;
                b.title = reason;
            }
            b.addEventListener('click', function () {
                if (state.scope === opt[0]) {
                    return;
                }
                state.scope = opt[0];
                renderSaveScope();
                markDirty(ui.code.value !== state.originalHTML || state.scope !== state.scopeOrig || Object.keys(state.postChanges || {}).length > 0);
            });
            seg.appendChild(b);
        });
        box.appendChild(seg);

        var note = document.createElement('p');
        note.className = 'wn-le-scope-note';
        if (reason) {
            note.textContent = reason + ' Edite só esta página, ou selecione um bloco mais pequeno com texto fixo.';
        } else if (state.scope === 'type') {
            note.textContent = 'Aplica-se a todos os singles de ' + tpl.label + ' onde este bloco seja igual ao original. Onde o bloco for diferente (tem dados próprios), fica como está.';
        } else if (state.currentPatch && state.currentPatch.scope === 'type') {
            note.textContent = 'Este bloco tem uma edição do modelo. Guardar aqui cria uma versão só para esta página.';
        } else {
            note.textContent = '';
        }
        note.hidden = !note.textContent;
        box.appendChild(note);
    }

    /* ── UI ─────────────────────────────────────────────────────────── */

    var ICONS = {
        pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
        close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
        x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>'
    };

    function buildUI() {
        var root = document.createElement('div');
        root.id = 'wn-le-ui';
        root.setAttribute('data-wn-le-ui', '1');

        root.innerHTML =
            '<button type="button" id="wn-le-toggle" aria-label="' + escAttr(S.edit || 'Editar página') + '" title="' + escAttr(S.edit || 'Editar página') + ' (Alt+E)">' +
                '<span class="wn-le-fab-icon wn-le-fab-pencil">' + ICONS.pencil + '</span>' +
                '<span class="wn-le-fab-icon wn-le-fab-close">' + ICONS.x + '</span>' +
            '</button>' +
            '<div id="wn-le-overlay" aria-hidden="true"></div>' +
            '<div id="wn-le-selected" aria-hidden="true"></div>' +
            '<div id="wn-le-tag" aria-hidden="true"></div>' +
            '<div id="wn-le-bar" role="status" aria-live="polite" hidden>' +
                '<span class="wn-le-bar-dot"></span>' +
                '<div class="wn-le-bar-text"><strong>Modo de edição</strong><span>' + escHtml(S.selectFirst || 'Clique em qualquer elemento da página para editar o HTML.') + '</span></div>' +
                '<span id="wn-le-count" class="wn-le-count" hidden>0</span>' +
                '<button type="button" id="wn-le-exit">' + escHtml(S.exit || 'Sair') + '</button>' +
            '</div>' +
            '<aside id="wn-le-panel" role="dialog" aria-labelledby="wn-le-panel-title" hidden>' +
                '<div class="wn-le-resize" role="separator" aria-orientation="vertical" aria-label="Redimensionar painel" tabindex="0" title="Arraste para alterar a largura · duplo clique para repor"></div>' +
                '<header class="wn-le-panel-head">' +
                    '<div class="wn-le-panel-title-wrap">' +
                        '<span class="wn-le-panel-icon">' + ICONS.pencil + '</span>' +
                        '<div>' +
                            '<h2 id="wn-le-panel-title">' + escHtml(S.title || 'Editar elemento') + '</h2>' +
                            '<div id="wn-le-crumb"></div>' +
                        '</div>' +
                    '</div>' +
                    '<button type="button" id="wn-le-close" class="wn-le-icon-btn" aria-label="' + escAttr(S.close || 'Fechar') + '">' + ICONS.close + '</button>' +
                '</header>' +
                '<div class="wn-le-panel-body">' +
                    '<div class="wn-le-tabs-row">' +
                        '<div class="wn-le-tabs" role="tablist">' +
                            '<button type="button" role="tab" class="wn-le-tab is-active" data-tab="content" aria-selected="true">Conteúdo</button>' +
                            '<button type="button" role="tab" class="wn-le-tab" data-tab="html" aria-selected="false">HTML</button>' +
                            '<button type="button" role="tab" class="wn-le-tab" data-tab="style" aria-selected="false">Style</button>' +
                        '</div>' +
                        '<span id="wn-le-status" class="wn-le-status">' + escHtml(S.original || 'Original') + '</span>' +
                    '</div>' +
                    '<div id="wn-le-pane-content" class="wn-le-pane" role="tabpanel"><div id="wn-le-form"></div></div>' +
                    '<div id="wn-le-pane-style" class="wn-le-pane" role="tabpanel" hidden><div id="wn-le-style"></div></div>' +
                    '<div id="wn-le-pane-html" class="wn-le-pane" role="tabpanel" hidden>' +
                        '<div class="wn-le-code-tools">' +
                            '<span id="wn-le-code-state" class="wn-le-hint"></span>' +
                            '<button type="button" id="wn-le-format" class="wn-le-btn wn-le-btn-sm" hidden>Formatar HTML</button>' +
                        '</div>' +
                        '<div id="wn-le-monaco" class="wn-le-monaco" hidden></div>' +
                        '<textarea id="wn-le-code" aria-label="HTML do elemento" spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off"></textarea>' +
                    '</div>' +
                    '<div id="wn-le-scope" class="wn-le-scope" hidden></div>' +
                    '<p class="wn-le-help">As alterações são guardadas para esta página e aplicadas a todos os visitantes. Scripts, iframes e atributos de evento são removidos por segurança.</p>' +
                '</div>' +
                '<footer class="wn-le-panel-foot">' +
                    '<div class="wn-le-foot-left">' +
                        '<button type="button" id="wn-le-revert" class="wn-le-btn wn-le-btn-danger-ghost" hidden>' + escHtml(S.revert || 'Reverter edição') + '</button>' +
                    '</div>' +
                    '<div class="wn-le-foot-right">' +
                        '<span class="wn-le-kbd-hint"><kbd>Ctrl</kbd>+<kbd>S</kbd></span>' +
                        '<button type="button" id="wn-le-cancel" class="wn-le-btn">' + escHtml(S.cancel || 'Cancelar') + '</button>' +
                        '<button type="button" id="wn-le-save" class="wn-le-btn wn-le-btn-primary" disabled>' + escHtml(S.save || 'Salvar') + '</button>' +
                    '</div>' +
                '</footer>' +
            '</aside>' +
            '<div id="wn-le-toasts" aria-live="polite"></div>';

        document.body.appendChild(root);

        ui.root     = root;
        ui.toggle   = document.getElementById('wn-le-toggle');
        ui.overlay  = document.getElementById('wn-le-overlay');
        ui.selected = document.getElementById('wn-le-selected');
        buildResizeHandles();
        ui.tag      = document.getElementById('wn-le-tag');
        ui.bar      = document.getElementById('wn-le-bar');
        ui.count    = document.getElementById('wn-le-count');
        ui.exit     = document.getElementById('wn-le-exit');
        ui.panel    = document.getElementById('wn-le-panel');
        ui.scope    = document.getElementById('wn-le-scope');
        ui.close    = document.getElementById('wn-le-close');
        ui.crumb    = document.getElementById('wn-le-crumb');
        ui.status   = document.getElementById('wn-le-status');
        ui.code     = document.getElementById('wn-le-code');
        ui.revert   = document.getElementById('wn-le-revert');
        ui.cancel   = document.getElementById('wn-le-cancel');
        ui.save     = document.getElementById('wn-le-save');
        ui.toasts   = document.getElementById('wn-le-toasts');
        ui.form     = document.getElementById('wn-le-form');
        ui.paneContent = document.getElementById('wn-le-pane-content');
        ui.paneHtml = document.getElementById('wn-le-pane-html');
        ui.paneStyle = document.getElementById('wn-le-pane-style');
        ui.styleForm = document.getElementById('wn-le-style');
        ui.monacoHost = document.getElementById('wn-le-monaco');
        ui.format   = document.getElementById('wn-le-format');
        ui.codeState = document.getElementById('wn-le-code-state');
        ui.resize   = root.querySelector('.wn-le-resize');
        ui.tabs     = root.querySelectorAll('.wn-le-tab');
    }

    /** Elementos que pertencem ao editor (ou à Biblioteca de Média aberta por ele). */
    /**
     * Interface do próprio WordPress e de ferramentas no front-end: barra de administração,
     * atalhos de leitor de ecrã e painéis de depuração. Nunca são editáveis e os cliques
     * nelas funcionam normalmente com o editor ligado.
     */
    var WP_CHROME = '#wpadminbar, .screen-reader-shortcut, #query-monitor-main, #qm, .qm-no-js';

    function isOwnUI(el) {
        return !!(el && el.closest && el.closest('#wn-le-ui, .media-modal, .media-modal-backdrop, .media-frame, .monaco-editor, .context-view, .monaco-aria-container, .wn-le-ignore, ' + WP_CHROME));
    }

    function escHtml(value) {
        return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function escAttr(value) {
        return escHtml(value).replace(/'/g, '&#39;');
    }

    /* ── Modo de edição ─────────────────────────────────────────────── */

    function toggleMode() {
        if (state.active) {
            exitMode();
        } else {
            enterMode();
        }
    }

    function enterMode() {
        if (state.active) {
            return;
        }
        state.active = true;
        document.documentElement.classList.add('wn-le-active');
        ui.toggle.classList.add('is-active');
        ui.toggle.setAttribute('aria-label', S.exit || 'Sair do modo de edição');
        ui.toggle.setAttribute('title', S.exit || 'Sair do modo de edição');
        ui.bar.hidden = false;
        revealPulse();
        showToast(S.selectFirst || 'Clique em qualquer elemento da página para editar o HTML.', 'info', 2600);
    }

    function exitMode() {
        if (!state.active) {
            return;
        }
        if (state.dirty && !window.confirm(S.discard || 'Descartar as alterações não salvas?')) {
            return;
        }

        closePanel(true, true);
        state.active = false;
        document.documentElement.classList.remove('wn-le-active');
        ui.toggle.classList.remove('is-active');
        ui.toggle.setAttribute('aria-label', S.edit || 'Editar página');
        ui.toggle.setAttribute('title', S.edit || 'Editar página');
        ui.bar.hidden = true;
        hideHover();
        hideSelected();
        clearReveal();
    }

    function revealPulse() {
        clearReveal();

        var nodes = document.querySelectorAll('main, section, article, header, footer, h1, h2, h3, h4, h5, h6, p, figure, img, blockquote, button');
        var count = 0;

        for (var i = 0; i < nodes.length; i++) {
            var el = nodes[i];
            if (count >= 140) {
                break;
            }
            if (isOwnUI(el) || !isVisible(el)) {
                continue;
            }
            state.revealed.push({ el: el, hadClass: el.hasAttribute('class'), hadStyle: el.hasAttribute('style') });
            el.style.setProperty('--wn-le-i', String(count));
            el.classList.add('wn-le-reveal');
            count++;
        }

        state.revealTimer = window.setTimeout(clearReveal, 2400);
    }

    function clearReveal() {
        if (state.revealTimer) {
            window.clearTimeout(state.revealTimer);
            state.revealTimer = 0;
        }

        // Repõe os atributos exatamente como estavam, para que o outerHTML
        // editado/guardado não leve classes ou estilos do editor.
        for (var i = 0; i < state.revealed.length; i++) {
            var item = state.revealed[i];
            item.el.classList.remove('wn-le-reveal');
            item.el.style.removeProperty('--wn-le-i');
            if (!item.hadClass && item.el.getAttribute('class') === '') {
                item.el.removeAttribute('class');
            }
            if (!item.hadStyle && item.el.getAttribute('style') === '') {
                item.el.removeAttribute('style');
            }
        }
        state.revealed = [];
    }

    /* ── Hover e seleção ────────────────────────────────────────────── */

    function onPointerMove(event) {
        if (!state.active) {
            return;
        }

        var el = document.elementFromPoint(event.clientX, event.clientY);
        if (!el || !isEditable(el) || el === state.selected) {
            hideHover();
            return;
        }

        state.hovering = el;
        showOverlay(ui.overlay, el);
        ui.overlay.classList.add('is-visible');

        ui.tag.textContent = labelFor(el);
        positionTag(el);
        ui.tag.classList.add('is-visible');
    }

    function hideHover() {
        state.hovering = null;
        ui.overlay.classList.remove('is-visible');
        ui.tag.classList.remove('is-visible');
    }

    function onClickCapture(event) {
        if (!state.active) {
            return;
        }
        if (isOwnUI(event.target)) {
            return;
        }

        var el = event.target;
        if (!isEditable(el)) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();

        if (state.panelOpen) {
            if (state.dirty) {
                showToast('Salve ou cancele a edição atual antes de escolher outro elemento.', 'warning');
                return;
            }
            closePanel(false, true);
        }

        selectElement(el);
    }

    function onAuxClickCapture(event) {
        if (!state.active || isOwnUI(event.target)) {
            return;
        }
        if (isEditable(event.target)) {
            event.preventDefault();
            event.stopPropagation();
        }
    }

    function onSubmitCapture(event) {
        if (state.active && !isOwnUI(event.target)) {
            event.preventDefault();
            event.stopPropagation();
        }
    }

    function selectElement(el) {
        if (!el || !isEditable(el)) {
            return;
        }

        clearReveal();

        state.selected     = el;
        state.parent       = el.parentNode;
        state.anchor       = el.nextSibling;
        state.baselineNodes = [el];
        state.currentNodes  = [el];
        state.currentEl     = el;
        state.originalHTML  = el.outerHTML;
        state.originalHash  = hash(el.outerHTML);
        state.selector      = selectorFor(el);
        state.currentPatch  = findPatchBySelector(state.selector);
        state.dirty         = false;
        state.revertArmed   = 0;

        ui.code.value = el.outerHTML;
        buildCrumb(el);
        ui.revert.hidden = !state.currentPatch;
        ui.revert.textContent = S.revert || 'Reverter edição';
        ui.revert.classList.remove('is-armed');

        state.altChange = null;
        state.postBinding = detectBinding(el);
        state.list = detectList(el);
        if (!state.list) {
            tryResolveList(el);
        }
        state.listType = null;
        state.pendingOrder = null;
        state.refreshAfterSave = false;
        state.postChanges = {};
        state.postOrig = new Map();
        resetStyleState();
        state.scope = state.currentPatch && state.currentPatch.scope === 'type' ? 'type' : 'page';
        state.scopeOrig = state.scope;
        renderSaveScope();

        markDirty(false);
        showOverlay(ui.selected, el);
        ui.selected.classList.add('is-visible');
        setTab('content');
        openPanel();
    }

    function buildCrumb(el) {
        ui.crumb.innerHTML = '';

        var chain = [];
        var node = el;
        while (node && node.nodeType === 1) {
            chain.unshift(node);
            if (node === document.body) {
                break;
            }
            node = node.parentElement;
        }

        for (var i = 0; i < chain.length; i++) {
            var item = chain[i];
            if (i > 0) {
                var sep = document.createElement('span');
                sep.className = 'wn-le-crumb-sep';
                sep.textContent = '›';
                ui.crumb.appendChild(sep);
            }

            if (item === document.body) {
                var body = document.createElement('span');
                body.className = 'wn-le-crumb-item is-current';
                body.textContent = 'body';
                ui.crumb.appendChild(body);
                continue;
            }

            var label = shortName(item);

            var button = document.createElement('button');
            button.type = 'button';
            button.className = 'wn-le-crumb-item' + (item === el ? ' is-current' : '');
            button.textContent = label;
            if (item !== el) {
                (function (target) {
                    button.addEventListener('click', function () {
                        if (state.dirty && !window.confirm(S.discard || 'Descartar as alterações não salvas?')) {
                            return;
                        }
                        revertPreview();
                        state.dirty = false;
                        closePanel(false, true);
                        selectElement(target);
                    });
                })(item);
            }
            ui.crumb.appendChild(button);
        }

        // Mostra o fim do caminho (o elemento atual) e atualiza os esbatidos.
        window.requestAnimationFrame(function () {
            ui.crumb.scrollLeft = ui.crumb.scrollWidth;
            updateCrumbFade();
        });
    }

    function updateCrumbFade() {
        var max = ui.crumb.scrollWidth - ui.crumb.clientWidth;
        ui.crumb.classList.toggle('has-more-left', ui.crumb.scrollLeft > 2);
        ui.crumb.classList.toggle('has-more-right', ui.crumb.scrollLeft < max - 2);
    }

    function onCrumbWheel(event) {
        // A roda vertical do rato desloca o caminho na horizontal.
        if (ui.crumb.scrollWidth <= ui.crumb.clientWidth || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
            return;
        }
        event.preventDefault();
        ui.crumb.scrollLeft += event.deltaY;
    }

    function showOverlay(node, el) {
        var rect = el.getBoundingClientRect();
        if (rect.width < 1 && rect.height < 1) {
            node.classList.remove('is-visible');
            return;
        }
        node.style.width  = Math.max(0, rect.width) + 'px';
        node.style.height = Math.max(0, rect.height) + 'px';
        node.style.transform = 'translate3d(' + rect.left + 'px,' + rect.top + 'px,0)';
        if (node === ui.selected) {
            // Pegas sempre à vista: não ficam por baixo do painel nem fora do ecrã.
            // Posição final do painel (pode ainda estar a deslizar), sem nunca passar o início da caixa.
            var limitX = window.innerWidth;
            if (ui.panel && state.selected) {
                limitX = window.innerWidth - ui.panel.offsetWidth - 16;
            }
            limitX = Math.max(limitX, rect.left + 40);
            node.style.setProperty('--wn-le-hx', Math.max(0, rect.right - limitX + 14) + 'px');
            node.style.setProperty('--wn-le-hy', Math.max(0, rect.bottom - window.innerHeight + 14) + 'px');
        }
    }

    function positionTag(el) {
        var rect = el.getBoundingClientRect();
        var gap = 7;
        var width = ui.tag.offsetWidth || 120;
        var height = ui.tag.offsetHeight || 22;

        var left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
        var top = rect.top - height - gap;
        if (top < 8) {
            top = rect.top + gap;
        }

        ui.tag.style.transform = 'translate3d(' + left + 'px,' + top + 'px,0)';
    }

    function syncOverlays() {
        if (!state.active) {
            return;
        }
        if (state.hovering && document.contains(state.hovering)) {
            showOverlay(ui.overlay, state.hovering);
            positionTag(state.hovering);
        }
        if (state.selected && state.currentEl && document.contains(state.currentEl)) {
            showOverlay(ui.selected, state.currentEl);
        }
    }

    /* ── Pegas de tamanho na caixa selecionada ──────────────────────── */

    /**
     * Direita (largura), baixo (altura) e canto. Grava pelo separador Style:
     * largura em px com max-width 100% (nunca transborda no telemóvel) e
     * altura como min-height (o conteúdo nunca fica cortado).
     */
    function buildResizeHandles() {
        ['e', 's', 'se'].forEach(function (dir) {
            var hd = document.createElement('span');
            hd.className = 'wn-le-handle wn-le-handle--' + dir;
            hd.setAttribute('data-dir', dir);
            hd.title = dir === 'e' ? 'Arrastar para mudar a largura' : (dir === 's' ? 'Arrastar para mudar a altura' : 'Arrastar para mudar o tamanho');
            hd.addEventListener('pointerdown', startResize);
            ui.selected.appendChild(hd);
        });
        ui.size = document.createElement('span');
        ui.size.className = 'wn-le-size-badge';
        ui.selected.appendChild(ui.size);
    }

    function snap(n) {
        return Math.max(8, Math.round(n / 4) * 4);
    }

    function startResize(event) {
        if (!state.currentEl || event.button !== 0) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        // O alcance (classe ou só este elemento) vem do separador Style.
        if (state.tab !== 'style') {
            setTab('style');
        }
        var dir = event.currentTarget.getAttribute('data-dir');
        var rect = state.currentEl.getBoundingClientRect();
        var drag = { dir: dir, x: event.clientX, y: event.clientY, w: rect.width, h: rect.height, frame: 0, setMax: false };
        var handle = event.currentTarget;
        handle.setPointerCapture(event.pointerId);
        ui.root.classList.add('is-resizing');

        function move(e) {
            drag.ex = e.clientX;
            drag.ey = e.clientY;
            if (drag.frame) {
                return;
            }
            drag.frame = window.requestAnimationFrame(function () {
                drag.frame = 0;
                var w = snap(drag.w + (drag.ex - drag.x));
                var h = snap(drag.h + (drag.ey - drag.y));
                if (dir !== 's') {
                    if (!drag.setMax) {
                        setProp('max-width', '100%');
                        drag.setMax = true;
                    }
                    setProp('width', w + 'px');
                }
                if (dir !== 'e') {
                    setProp('min-height', h + 'px');
                }
                ui.size.textContent = Math.round(state.currentEl.getBoundingClientRect().width) + ' × ' + Math.round(state.currentEl.getBoundingClientRect().height);
            });
        }

        function end() {
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', end);
            handle.removeEventListener('pointercancel', end);
            ui.root.classList.remove('is-resizing');
            ui.size.textContent = '';
            renderStyle();
        }

        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
    }

    function hideSelected() {
        ui.selected.classList.remove('is-visible');
    }

    /* ── Painel ─────────────────────────────────────────────────────── */

    function openPanel() {
        state.panelOpen = true;
        state.lastFocus = document.activeElement;

        if (state.panelHideTimer) {
            window.clearTimeout(state.panelHideTimer);
            state.panelHideTimer = 0;
        }

        ui.panel.hidden = false;
        ui.root.classList.add('is-panel-open');
        // Só com o painel visível há largura para posicionar o caminho no fim.
        ui.crumb.scrollLeft = ui.crumb.scrollWidth;
        updateCrumbFade();

        window.requestAnimationFrame(function () {
            ui.panel.classList.add('is-open');
        });

        window.setTimeout(function () {
            if (state.tab === 'html' && state.monaco) {
                state.monaco.focus();
                return;
            }
            var target = state.tab === 'html'
                ? ui.code
                : ui.form.querySelector('[contenteditable], input, textarea, button');
            if (!target) {
                return;
            }
            try {
                target.focus({ preventScroll: true });
            } catch (e) {
                target.focus();
            }
            if (target === ui.code) {
                ui.code.setSelectionRange(0, 0);
            }
        }, 60);
    }

    function closePanel(revert, immediate) {
        if (!state.panelOpen) {
            return;
        }

        if (revert) {
            revertPreview();
        }

        state.panelOpen = false;
        ui.panel.classList.remove('is-open');
        ui.root.classList.remove('is-panel-open');
        hideSelected();
        hideHover();

        var finish = function () {
            ui.panel.hidden = true;
            state.selected = null;
            state.currentEl = null;
            state.currentNodes = [];
            state.baselineNodes = [];
            state.parent = null;
            state.anchor = null;
            state.currentPatch = null;
            state.dirty = false;
            state.saving = false;
            markDirty(false);
        };

        if (immediate) {
            finish();
        } else {
            state.panelHideTimer = window.setTimeout(finish, 200);
        }

        if (state.lastFocus && state.lastFocus.focus && document.contains(state.lastFocus)) {
            try {
                state.lastFocus.focus({ preventScroll: true });
            } catch (e) {
                state.lastFocus.focus();
            }
        }
    }

    function markDirty(dirty) {
        state.dirty = !!dirty || styleDirty() || (!!CFG.template && !!state.selector && state.scope !== state.scopeOrig);
        ui.save.disabled = !state.dirty || state.saving;
        ui.save.textContent = state.saving ? (S.saving || 'Salvando...') : (S.save || 'Salvar');

        if (state.dirty) {
            setStatus(S.dirty || 'Alterações não salvas', 'is-dirty');
        } else if (state.currentPatch) {
            setStatus(S.edited || 'Editado', 'is-edited');
        } else {
            setStatus(S.original || 'Original', '');
        }
    }

    function setStatus(text, cls) {
        ui.status.textContent = text;
        ui.status.className = 'wn-le-status' + (cls ? ' ' + cls : '');
    }

    function renderPatchCount() {
        var count = CFG.patches.length;
        ui.count.textContent = count === 1 ? '1 edição' : count + ' edições';
        ui.count.hidden = count === 0;
    }

    /* ── Separador "Conteúdo": formulários por tipo de elemento ────── */

    var INLINE_TAGS = ['STRONG', 'EM', 'B', 'I', 'U', 'S', 'SPAN', 'A', 'BR', 'SMALL', 'MARK', 'CODE', 'SUP', 'SUB', 'ABBR', 'TIME', 'DEL', 'INS', 'Q', 'CITE'];

    function setTab(name) {
        state.tab = name === 'html' || name === 'style' ? name : 'content';
        for (var i = 0; i < ui.tabs.length; i++) {
            var on = ui.tabs[i].getAttribute('data-tab') === state.tab;
            ui.tabs[i].classList.toggle('is-active', on);
            ui.tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
        }
        ui.paneContent.hidden = state.tab !== 'content';
        ui.paneHtml.hidden = state.tab !== 'html';
        ui.paneStyle.hidden = state.tab !== 'style';
        ui.root.classList.toggle('is-style-tab', state.tab === 'style');
        if (state.tab === 'content') {
            renderForm();
        } else if (state.tab === 'style') {
            renderStyle();
        } else {
            showCodeEditor();
        }
    }

    /* ── Separador "Style": propriedades CSS como num editor de design ── */

    var STYLE_SKIP_CLASS = /^(wn-le-|post-\d|type-|status-|format-|hentry$|wp-image-|attachment-|size-|is-|has-|js-|elementor-element-)/;

    function styleState() {
        if (!state.style) {
            state.style = { scope: '', selector: '', changes: {}, origStyle: null, origEl: null };
        }
        return state.style;
    }

    function resetStyleState() {
        clearStylePreview();
        state.style = null;
    }

    /** Seletores possíveis para o elemento: classes, combinação, id. */
    function styleCandidates(node) {
        var out = [];
        var classes = Array.prototype.filter.call(node.classList || [], function (c) {
            return !STYLE_SKIP_CLASS.test(c) && /^[A-Za-z_-][\w-]*$/.test(c);
        });
        classes.forEach(function (c) {
            out.push('.' + c);
        });
        if (classes.length > 1) {
            out.push('.' + classes.join('.'));
        }
        if (node.id && /^[A-Za-z][\w-]*$/.test(node.id)) {
            out.push('#' + node.id);
        }
        return out;
    }

    function savedRule(selector) {
        var rules = CFG.cssRules || {};
        return (selector && rules[selector]) || {};
    }

    /** Valor escrito (não calculado) da propriedade, no alcance atual. */
    function authored(prop) {
        var st = styleState();
        if (Object.prototype.hasOwnProperty.call(st.changes, prop)) {
            return st.changes[prop];
        }
        if (st.scope === 'element') {
            return state.currentEl ? state.currentEl.style.getPropertyValue(prop) : '';
        }
        return savedRule(st.selector)[prop] || '';
    }

    function computed(prop) {
        return state.currentEl ? window.getComputedStyle(state.currentEl).getPropertyValue(prop).trim() : '';
    }

    function isSet(prop) {
        return authored(prop) !== '';
    }

    function previewStyleEl(id) {
        var node = document.getElementById(id);
        if (!node) {
            node = document.createElement('style');
            node.id = id;
            document.head.appendChild(node);
        }
        return node;
    }

    function ruleText(selector, props) {
        var decl = Object.keys(props).filter(function (p) {
            return props[p] !== '';
        }).map(function (p) {
            return p + ':' + props[p];
        }).join(';');
        if (!decl) {
            return '';
        }
        var sel = /^(html|body|:root)\b/i.test(selector) ? selector : ':root ' + selector.split(',').join(', :root ');
        return sel + '{' + decl + '}';
    }

    function renderSavedStyles() {
        var rules = CFG.cssRules || {};
        previewStyleEl('wn-le-style-saved').textContent = Object.keys(rules).map(function (sel) {
            return ruleText(sel, rules[sel]);
        }).join('\n');
    }

    function applyStylePreview() {
        var st = styleState();
        if (st.scope === 'class') {
            var merged = Object.assign({}, savedRule(st.selector), st.changes);
            previewStyleEl('wn-le-style-preview').textContent = ruleText(st.selector, merged);
            return;
        }

        // Só este elemento: altera o atributo style do modelo (vai no patch da página).
        var model = getModel();
        if (!model || !state.currentEl) {
            return;
        }
        if (st.origEl !== state.currentEl) {
            st.origEl = state.currentEl;
            st.origStyle = state.currentEl.getAttribute('style');
        }
        Object.keys(st.changes).forEach(function (p) {
            model.style.setProperty(p, st.changes[p]);
            state.currentEl.style.setProperty(p, st.changes[p]);
        });
        if (!model.getAttribute('style')) {
            model.removeAttribute('style');
            state.currentEl.removeAttribute('style');
        }
        ui.code.value = model.outerHTML;
        if (state.monaco) {
            state.syncingMonaco = true;
            state.monaco.setValue(ui.code.value);
            state.syncingMonaco = false;
        }
    }

    function clearStylePreview() {
        var p = document.getElementById('wn-le-style-preview');
        if (p) {
            p.textContent = '';
        }
        var st = state.style;
        if (st && st.origEl) {
            if (!st.origStyle) {
                st.origEl.removeAttribute('style');
            } else {
                st.origEl.setAttribute('style', st.origStyle);
            }
            st.origEl = null;
        }
    }

    function styleDirty() {
        var st = state.style;
        return !!(st && st.scope === 'class' && Object.keys(st.changes).length);
    }

    function setProp(prop, value) {
        var st = styleState();
        st.changes[prop] = value == null ? '' : String(value).trim();
        applyStylePreview();
        markDirty(true);
        if (state.currentEl) {
            showOverlay(ui.selected, state.currentEl);
        }
        var mark = ui.styleForm.querySelectorAll('[data-prop~="' + prop + '"]');
        for (var i = 0; i < mark.length; i++) {
            mark[i].classList.add('is-set');
        }
    }

    function saveCss() {
        var st = styleState();
        return postAjax({
            action: 'wn_le_save_css',
            selector: st.selector,
            props: JSON.stringify(st.changes)
        }).then(function (data) {
            CFG.cssRules = data.rules || {};
            st.changes = {};
            renderSavedStyles();
            previewStyleEl('wn-le-style-preview').textContent = '';
        });
    }

    /* Controlos */

    function parseLen(v) {
        var m = /^(-?\d*\.?\d+)([a-z%]*)$/i.exec(String(v || '').trim());
        return m ? { n: parseFloat(m[1]), u: m[2] } : null;
    }

    function round(n) {
        return Math.round(n * 100) / 100;
    }

    /**
     * Campo numérico com rótulo curto (arrastar o rótulo altera o valor,
     * setas ↑↓ incrementam, Shift ×10). Aceita unidades (px, rem, %, vh…).
     */
    function numField(label, prop, opts) {
        opts = opts || {};
        var props = opts.props || [prop];
        var wrap = el('label', { 'class': 'wn-le-num', 'data-prop': props.join(' '), title: opts.title || prop });
        if (props.some(isSet)) {
            wrap.classList.add('is-set');
        }
        var lab = el('span', { 'class': 'wn-le-num-label' }, label);
        var input = el('input', { type: 'text', 'class': 'wn-le-num-input', spellcheck: 'false', autocomplete: 'off' });
        var shown = opts.read ? opts.read() : (authored(prop) || computed(prop));
        input.value = opts.format ? opts.format(shown) : shown;
        var unit = opts.unit == null ? 'px' : opts.unit;

        function commit(v) {
            v = String(v).trim();
            if (/^-?\d*\.?\d+$/.test(v) && unit) {
                v += unit;
            }
            var out = opts.write ? opts.write(v) : v;
            props.forEach(function (p) {
                setProp(p, out);
            });
            if (opts.onChange) {
                opts.onChange(v);
            }
        }

        input.addEventListener('change', function () {
            commit(input.value);
        });
        input.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') {
                e.preventDefault();
                commit(input.value);
                return;
            }
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') {
                return;
            }
            var len = parseLen(input.value) || { n: 0, u: unit };
            e.preventDefault();
            var step = (opts.step || 1) * (e.shiftKey ? 10 : 1) * (e.key === 'ArrowUp' ? 1 : -1);
            var n = round(len.n + step);
            if (opts.min != null) {
                n = Math.max(opts.min, n);
            }
            if (opts.max != null) {
                n = Math.min(opts.max, n);
            }
            input.value = n + (len.u || '');
            commit(input.value);
        });

        lab.addEventListener('pointerdown', function (e) {
            var len = parseLen(input.value) || { n: 0, u: unit };
            var startX = e.clientX;
            var start = len.n;
            lab.setPointerCapture(e.pointerId);
            document.documentElement.classList.add('wn-le-scrubbing');
            function move(ev) {
                var n = round(start + Math.round((ev.clientX - startX) / 2) * (opts.step || 1) * (ev.shiftKey ? 10 : 1));
                if (opts.min != null) {
                    n = Math.max(opts.min, n);
                }
                if (opts.max != null) {
                    n = Math.min(opts.max, n);
                }
                input.value = n + (len.u || '');
                commit(input.value);
            }
            function up() {
                lab.removeEventListener('pointermove', move);
                lab.removeEventListener('pointerup', up);
                document.documentElement.classList.remove('wn-le-scrubbing');
            }
            lab.addEventListener('pointermove', move);
            lab.addEventListener('pointerup', up);
            e.preventDefault();
        });

        wrap.appendChild(lab);
        wrap.appendChild(input);
        if (opts.suffix) {
            wrap.appendChild(el('span', { 'class': 'wn-le-num-suffix' }, opts.suffix));
        }
        return wrap;
    }

    function selectField(label, prop, options, opts) {
        opts = opts || {};
        var wrap = el('label', { 'class': 'wn-le-num wn-le-sel', 'data-prop': prop, title: prop });
        if (isSet(prop)) {
            wrap.classList.add('is-set');
        }
        if (label) {
            wrap.appendChild(el('span', { 'class': 'wn-le-num-label' }, label));
        }
        var select = el('select', { 'class': 'wn-le-num-input' });
        var cur = opts.read ? opts.read() : (authored(prop) || computed(prop));
        var found = false;
        options.forEach(function (o) {
            var opt = el('option', { value: o[0] }, o[1]);
            if (o[0] === cur) {
                opt.selected = true;
                found = true;
            }
            select.appendChild(opt);
        });
        if (!found && cur && !opts.read) {
            var extra = el('option', { value: cur }, cur);
            extra.selected = true;
            select.insertBefore(extra, select.firstChild);
        }
        select.addEventListener('change', function () {
            if (opts.onSelect) {
                opts.onSelect(select.value);
            } else {
                setProp(prop, select.value);
            }
        });
        wrap.appendChild(select);
        return wrap;
    }

    function segmented(prop, options, current, onPick) {
        var wrap = el('div', { 'class': 'wn-le-seg', role: 'group', 'data-prop': prop });
        options.forEach(function (o) {
            var b = el('button', { type: 'button', 'class': 'wn-le-seg-btn' + (o[0] === current ? ' is-on' : ''), title: o[2] || o[1], 'aria-label': o[2] || o[1] });
            b.innerHTML = o[1];
            b.addEventListener('click', function () {
                Array.prototype.forEach.call(wrap.children, function (c) {
                    c.classList.toggle('is-on', c === b);
                });
                if (onPick) {
                    onPick(o[0]);
                } else {
                    setProp(prop, o[0]);
                }
            });
            wrap.appendChild(b);
        });
        return wrap;
    }

    function toHex(color) {
        var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/i.exec(color || '');
        if (m) {
            return '#' + [m[1], m[2], m[3]].map(function (x) {
                return ('0' + parseInt(x, 10).toString(16)).slice(-2);
            }).join('');
        }
        return /^#[0-9a-f]{6}$/i.test(color || '') ? color : '#000000';
    }

    function colorAlpha(color) {
        var m = /rgba\([^)]*,\s*([\d.]+)\)/i.exec(color || '');
        return m ? parseFloat(m[1]) : (/transparent/i.test(color || '') ? 0 : 1);
    }

    function colorField(prop, opts) {
        opts = opts || {};
        var wrap = el('div', { 'class': 'wn-le-num wn-le-color', 'data-prop': prop });
        if (isSet(prop)) {
            wrap.classList.add('is-set');
        }
        var value = opts.read ? opts.read() : (authored(prop) || computed(prop));
        var swatch = el('input', { type: 'color', 'class': 'wn-le-swatch', title: 'Escolher cor' });
        swatch.value = toHex(value);
        var text = el('input', { type: 'text', 'class': 'wn-le-num-input', spellcheck: 'false', autocomplete: 'off' });
        text.value = value;
        var alpha = el('input', { type: 'text', 'class': 'wn-le-num-input wn-le-alpha', title: 'Opacidade da cor' });
        alpha.value = Math.round(colorAlpha(value) * 100) + '%';

        function out(v) {
            if (opts.write) {
                opts.write(v);
            } else {
                setProp(prop, v);
            }
        }
        function fromSwatch() {
            var a = Math.max(0, Math.min(100, parseFloat(alpha.value) || 0)) / 100;
            var hex = swatch.value;
            var v = a >= 1 ? hex : 'rgba(' + parseInt(hex.substr(1, 2), 16) + ', ' + parseInt(hex.substr(3, 2), 16) + ', ' + parseInt(hex.substr(5, 2), 16) + ', ' + a + ')';
            text.value = v;
            out(v);
        }
        swatch.addEventListener('input', fromSwatch);
        alpha.addEventListener('change', fromSwatch);
        text.addEventListener('change', function () {
            swatch.value = toHex(text.value);
            alpha.value = Math.round(colorAlpha(text.value) * 100) + '%';
            out(text.value);
        });

        wrap.appendChild(swatch);
        wrap.appendChild(text);
        wrap.appendChild(alpha);
        return wrap;
    }

    function checkRow(label, checked, onToggle, prop) {
        var row = el('label', { 'class': 'wn-le-check-row wn-le-style-check', 'data-prop': prop || '' });
        var box = el('input', { type: 'checkbox', 'class': 'wn-le-check' });
        box.checked = !!checked;
        box.addEventListener('change', function () {
            onToggle(box.checked);
        });
        row.appendChild(box);
        row.appendChild(el('span', null, label));
        return row;
    }

    function row() {
        var r = el('div', { 'class': 'wn-le-style-row' });
        for (var i = 0; i < arguments.length; i++) {
            if (arguments[i]) {
                r.appendChild(arguments[i]);
            }
        }
        return r;
    }

    /**
     * Secção do painel. `active` decide se começa aberta; com `onAdd`/`onRemove`
     * mostra "+"/"−" (como Fill, Border, Shadow…).
     */
    function section(title, opts) {
        opts = opts || {};
        var sec = el('section', { 'class': 'wn-le-style-sec' + (opts.active === false ? ' is-empty' : '') });
        var head = el('div', { 'class': 'wn-le-style-head' });
        head.appendChild(el('h3', null, title));
        var body = el('div', { 'class': 'wn-le-style-body' });

        if (opts.onAdd || opts.onRemove) {
            var on = opts.active !== false;
            var btn = el('button', { type: 'button', 'class': 'wn-le-style-add', 'aria-label': (on ? 'Remover ' : 'Adicionar ') + title });
            btn.innerHTML = on ? '&minus;' : '+';
            btn.addEventListener('click', function () {
                if (on) {
                    opts.onRemove();
                } else {
                    opts.onAdd();
                }
                renderStyle();
            });
            head.appendChild(btn);
            head.addEventListener('click', function (e) {
                if (!on && e.target === head.firstChild) {
                    btn.click();
                }
            });
        }

        sec.appendChild(head);
        if (opts.active !== false) {
            sec.appendChild(body);
        }
        ui.styleForm.appendChild(sec);
        return body;
    }

    /* Sombras: "x y blur spread cor [inset]" (separadas por vírgulas). */

    function splitShadows(v) {
        if (!v || v === 'none') {
            return [];
        }
        var parts = [];
        var depth = 0;
        var cur = '';
        for (var i = 0; i < v.length; i++) {
            var c = v[i];
            depth += c === '(' ? 1 : (c === ')' ? -1 : 0);
            if (c === ',' && !depth) {
                parts.push(cur.trim());
                cur = '';
            } else {
                cur += c;
            }
        }
        if (cur.trim()) {
            parts.push(cur.trim());
        }
        return parts.map(function (p) {
            var color = (/(rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-f]{3,8}\b|\b[a-z]+\b(?<!inset))/i.exec(p.replace(/\binset\b/i, '')) || [''])[0];
            var nums = p.replace(color, '').replace(/\binset\b/i, '').trim().split(/\s+/).filter(Boolean);
            return {
                inset: /\binset\b/i.test(p),
                x: nums[0] || '0px',
                y: nums[1] || '0px',
                blur: nums[2] || '0px',
                spread: nums[3] || '0px',
                color: color || 'rgba(0, 0, 0, 0.25)'
            };
        });
    }

    function joinShadows(list) {
        return list.length ? list.map(function (s) {
            return (s.inset ? 'inset ' : '') + [s.x, s.y, s.blur, s.spread, s.color].join(' ');
        }).join(', ') : 'none';
    }

    function shadowSection(title, inset) {
        var all = splitShadows(authored('box-shadow') || computed('box-shadow'));
        var mine = all.filter(function (s) {
            return s.inset === inset;
        })[0];

        function write(next) {
            var list = splitShadows(authored('box-shadow') || computed('box-shadow')).filter(function (s) {
                return s.inset !== inset;
            });
            if (next) {
                list.push(next);
            }
            setProp('box-shadow', joinShadows(list));
        }

        var body = section(title, {
            active: !!mine,
            onAdd: function () {
                write({ inset: inset, x: '0px', y: inset ? '2px' : '4px', blur: inset ? '4px' : '12px', spread: '0px', color: 'rgba(0, 0, 0, 0.15)' });
            },
            onRemove: function () {
                write(null);
            }
        });
        if (!mine) {
            return;
        }
        function field(label, key) {
            return numField(label, 'box-shadow', {
                read: function () {
                    return mine[key];
                },
                write: function (v) {
                    mine[key] = v;
                    write(mine);
                    return authored('box-shadow');
                },
                props: []
            });
        }
        body.appendChild(row(field('X', 'x'), field('Y', 'y')));
        body.appendChild(row(field('Blur', 'blur'), field('Spread', 'spread')));
        body.appendChild(colorField('box-shadow', {
            read: function () {
                return mine.color;
            },
            write: function (v) {
                mine.color = v;
                write(mine);
            }
        }));
    }

    /* Filtros: blur, brilho, contraste, cinzento, saturação. */

    var FILTERS = [['blur', 'Blur', 'px', 0], ['brightness', 'Brilho', '%', 100], ['contrast', 'Contraste', '%', 100], ['grayscale', 'Cinzento', '%', 0], ['saturate', 'Saturação', '%', 100]];

    function readFilters() {
        var v = authored('filter') || computed('filter');
        var out = {};
        (v === 'none' ? '' : v).replace(/([a-z-]+)\(([^)]*)\)/gi, function (m, name, arg) {
            out[name] = arg;
        });
        return out;
    }

    function writeFilters(map) {
        var list = FILTERS.filter(function (f) {
            return map[f[0]] != null && map[f[0]] !== '';
        }).map(function (f) {
            return f[0] + '(' + map[f[0]] + ')';
        });
        setProp('filter', list.length ? list.join(' ') : 'none');
    }

    /* Render */

    function renderStyle() {
        if (!ui.styleForm) {
            return;
        }
        var node = state.currentEl;
        ui.styleForm.innerHTML = '';
        if (!node) {
            return;
        }
        var st = styleState();
        var candidates = styleCandidates(node);

        if (!st.scope) {
            st.scope = CFG.canCss && candidates.length ? 'class' : 'element';
            st.selector = candidates[0] || '';
        }
        if (st.scope === 'class') {
            applyStylePreview();
        }

        renderScope(candidates);

        var cs = window.getComputedStyle(node);
        var display = cs.display;
        var isFlex = /flex|grid/.test(display);
        var isText = /\S/.test(node.textContent || '');

        renderLayoutSection(node, cs);
        renderFlexSection(cs, isFlex);
        renderSpacingSection();

        var radius = section('Radius');
        var r = parseLen(authored('border-radius') || computed('border-top-left-radius')) || { n: 0 };
        var slider = el('input', { type: 'range', min: '0', max: '64', step: '1', 'class': 'wn-le-range' });
        slider.value = String(Math.min(64, r.n));
        var rNum = numField('', 'border-radius', { min: 0, read: function () {
            return authored('border-radius') || computed('border-top-left-radius');
        } });
        slider.addEventListener('input', function () {
            rNum.querySelector('input').value = slider.value + 'px';
            setProp('border-radius', slider.value + 'px');
        });
        rNum.querySelector('input').addEventListener('change', function () {
            var l = parseLen(this.value);
            if (l) {
                slider.value = String(Math.min(64, l.n));
            }
        });
        radius.appendChild(row(slider, rNum));

        var blend = section('Blending');
        blend.appendChild(row(
            numField('▦', 'opacity', {
                unit: '%', min: 0, max: 100,
                title: 'Opacidade',
                read: function () {
                    return Math.round(parseFloat(authored('opacity') || computed('opacity') || '1') * 100) + '%';
                },
                write: function (v) {
                    return String(Math.max(0, Math.min(100, parseFloat(v) || 0)) / 100);
                }
            }),
            selectField('', 'mix-blend-mode', [['normal', 'Normal'], ['multiply', 'Multiply'], ['screen', 'Screen'], ['overlay', 'Overlay'], ['darken', 'Darken'], ['lighten', 'Lighten'], ['difference', 'Difference'], ['luminosity', 'Luminosity']])
        ));

        if (isText) {
            renderTypeSection();
        }

        var bg = authored('background-color') || computed('background-color');
        var fill = section('Fill', {
            active: colorAlpha(bg) > 0,
            onAdd: function () {
                setProp('background-color', '#ffffff');
            },
            onRemove: function () {
                setProp('background-color', 'transparent');
            }
        });
        if (colorAlpha(bg) > 0) {
            fill.appendChild(colorField('background-color'));
        }

        lineSection('Outline', 'outline');
        lineSection('Border', 'border');
        shadowSection('Shadow', false);
        shadowSection('Inner shadow', true);

        var filters = readFilters();
        var fBody = section('Filters', {
            active: Object.keys(filters).length > 0,
            onAdd: function () {
                writeFilters({ blur: '0px', brightness: '100%' });
            },
            onRemove: function () {
                setProp('filter', 'none');
            }
        });
        if (Object.keys(filters).length) {
            FILTERS.forEach(function (f) {
                fBody.appendChild(numField(f[1], 'filter', {
                    unit: f[2],
                    min: 0,
                    props: [],
                    read: function () {
                        return filters[f[0]] != null ? filters[f[0]] : f[3] + f[2];
                    },
                    write: function (v) {
                        filters[f[0]] = v;
                        writeFilters(filters);
                        return authored('filter');
                    }
                }));
            });
        }

        var foot = el('div', { 'class': 'wn-le-style-foot' });
        var reset = el('button', { type: 'button', 'class': 'wn-le-style-reset' }, st.scope === 'class' ? 'Repor estilos de ' + st.selector : 'Repor estilos deste elemento');
        reset.addEventListener('click', function () {
            if (st.scope === 'class') {
                Object.keys(savedRule(st.selector)).forEach(function (p) {
                    st.changes[p] = '';
                });
                Object.keys(st.changes).forEach(function (p) {
                    st.changes[p] = '';
                });
                applyStylePreview();
                markDirty(true);
            } else {
                var model = getModel();
                if (model) {
                    model.removeAttribute('style');
                    st.changes = {};
                    commitModel(model);
                }
            }
            renderStyle();
        });
        foot.appendChild(reset);
        ui.styleForm.appendChild(foot);
    }

    function renderScope(candidates) {
        var st = styleState();
        var box = el('div', { 'class': 'wn-le-scope' });
        var options = [];
        if (CFG.canCss) {
            candidates.forEach(function (c) {
                options.push([c, c]);
            });
        }
        options.push(['__element', 'Só este elemento']);

        var sel = el('select', { 'class': 'wn-le-input' });
        options.forEach(function (o) {
            var opt = el('option', { value: o[0] }, o[1]);
            if ((st.scope === 'element' && o[0] === '__element') || (st.scope === 'class' && o[0] === st.selector)) {
                opt.selected = true;
            }
            sel.appendChild(opt);
        });
        sel.addEventListener('change', function () {
            var pending = Object.keys(st.changes).length;
            if (pending && !window.confirm('Mudar o alcance descarta os estilos ainda não salvos. Continuar?')) {
                sel.value = st.scope === 'element' ? '__element' : st.selector;
                return;
            }
            if (st.scope === 'element' && pending) {
                revertPreview();
                ui.code.value = state.originalHTML;
            }
            clearStylePreview();
            st.changes = {};
            if (sel.value === '__element') {
                st.scope = 'element';
                st.selector = '';
            } else {
                st.scope = 'class';
                st.selector = sel.value;
            }
            markDirty(ui.code.value !== state.originalHTML);
            renderStyle();
        });

        box.appendChild(el('span', { 'class': 'wn-le-label' }, 'Aplicar a'));
        box.appendChild(sel);

        var hint;
        if (st.scope === 'class') {
            var count = 0;
            try {
                count = document.querySelectorAll(st.selector).length;
            } catch (e) {
                count = 0;
            }
            hint = 'Grava no CSS adicional do tema e afeta ' + (count === 1 ? '1 elemento nesta página' : count + ' elementos nesta página') + ' (e o mesmo seletor no resto do site).';
        } else {
            hint = CFG.canCss
                ? (candidates.length ? 'Grava como style no elemento, só nesta página.' : 'Este elemento não tem classe nem id: os estilos ficam só nele, nesta página.')
                : 'Grava como style no elemento, só nesta página.';
        }
        box.appendChild(el('p', { 'class': 'wn-le-hint' }, hint));
        ui.styleForm.appendChild(box);
    }

    function sizeMode(prop) {
        var a = authored(prop);
        if (a === '100%') {
            return 'fill';
        }
        if (/fit-content|max-content/.test(a)) {
            return 'fit';
        }
        if (a && a !== 'auto') {
            return 'fixed';
        }
        return 'auto';
    }

    function sizeControl(label, prop, node) {
        var mode = sizeMode(prop);
        var wrap = el('div', { 'class': 'wn-le-size' });
        var current = mode === 'fixed' ? authored(prop) : (prop === 'width' ? node.offsetWidth : node.offsetHeight) + 'px';
        var num = numField(label, prop, {
            min: 0,
            read: function () {
                return current;
            },
            onChange: function () {
                modeSel.querySelector('select').value = 'fixed';
            }
        });
        var modeSel = selectField('', prop, [['auto', 'Auto'], ['fixed', 'Fixed'], ['fill', 'Fill'], ['fit', 'Fit']], {
            read: function () {
                return mode;
            },
            onSelect: function (v) {
                setProp(prop, v === 'fill' ? '100%' : (v === 'fit' ? 'fit-content' : (v === 'auto' ? 'auto' : num.querySelector('input').value)));
                renderStyle();
            }
        });
        modeSel.classList.add('wn-le-size-mode');
        wrap.appendChild(num);
        wrap.appendChild(modeSel);
        return wrap;
    }

    function renderLayoutSection(node, cs) {
        var body = section('Layout');
        body.appendChild(row(sizeControl('W', 'width', node), sizeControl('H', 'height', node)));

        var more = el('details', { 'class': 'wn-le-style-more' });
        if (['min-width', 'max-width', 'min-height', 'max-height'].some(isSet)) {
            more.open = true;
        }
        more.appendChild(el('summary', null, 'Mín. e máx.'));
        more.appendChild(row(numField('Min W', 'min-width', { min: 0 }), numField('Max W', 'max-width', { min: 0 })));
        more.appendChild(row(numField('Min H', 'min-height', { min: 0 }), numField('Max H', 'max-height', { min: 0 })));
        body.appendChild(more);

        var pos = authored('position') || cs.position;
        body.appendChild(row(
            checkRow('Absolute position', pos === 'absolute', function (on) {
                setProp('position', on ? 'absolute' : 'relative');
                renderStyle();
            }, 'position'),
            null
        ));
        if (pos === 'absolute' || pos === 'fixed') {
            body.appendChild(row(numField('X', 'left'), numField('Y', 'top')));
        }
        body.appendChild(row(checkRow('Clip content', (authored('overflow') || cs.overflow) === 'hidden', function (on) {
            setProp('overflow', on ? 'hidden' : 'visible');
        }, 'overflow'), null));
        body.appendChild(row(
            selectField('Display', 'display', [['block', 'Block'], ['inline-block', 'Inline block'], ['inline', 'Inline'], ['flex', 'Flex'], ['grid', 'Grid'], ['none', 'Oculto']], {
                onSelect: function (v) {
                    setProp('display', v);
                    renderStyle();
                }
            }),
            numField('Z', 'z-index', { unit: '', title: 'z-index (camada)' })
        ));
    }

    var ICON_DOWN = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3v10M4 9l4 4 4-4"/></svg>';
    var ICON_RIGHT = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 8h10M9 4l4 4-4 4"/></svg>';
    var ICON_WRAP = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2 4h10a2 2 0 0 1 0 4H5M7 6 5 8l2 2M2 12h5"/></svg>';

    function renderFlexSection(cs, isFlex) {
        var body = section('Flex', {
            active: isFlex,
            onAdd: function () {
                setProp('display', 'flex');
            },
            onRemove: function () {
                setProp('display', 'block');
            }
        });
        if (!isFlex) {
            return;
        }
        var isGrid = /grid/.test(cs.display);
        var dir = authored('flex-direction') || cs.flexDirection;
        var column = /column/.test(dir);

        var grid = el('div', { 'class': 'wn-le-align', role: 'group', 'aria-label': 'Alinhamento' });
        var vals = ['flex-start', 'center', 'flex-end'];
        var norm = function (v) {
            return v === 'start' || v === 'normal' || v === 'stretch' || v === 'left' ? 'flex-start' : (v === 'end' || v === 'right' ? 'flex-end' : v);
        };
        var jc = norm(authored('justify-content') || cs.justifyContent);
        var ai = norm(authored('align-items') || cs.alignItems);
        for (var y = 0; y < 3; y++) {
            for (var x = 0; x < 3; x++) {
                (function (x, y) {
                    var h = vals[x];
                    var v = vals[y];
                    var on = column ? (jc === v && ai === h) : (jc === h && ai === v);
                    var cell = el('button', { type: 'button', 'class': 'wn-le-align-cell' + (on ? ' is-on' : ''), 'aria-label': 'Alinhar ' + ['topo', 'meio', 'base'][y] + ' ' + ['esquerda', 'centro', 'direita'][x] });
                    cell.addEventListener('click', function () {
                        setProp('justify-content', column ? v : h);
                        setProp('align-items', column ? h : v);
                        Array.prototype.forEach.call(grid.children, function (c) {
                            c.classList.toggle('is-on', c === cell);
                        });
                    });
                    grid.appendChild(cell);
                })(x, y);
            }
        }

        var side = el('div', { 'class': 'wn-le-flex-side' });
        if (!isGrid) {
            var dirRow = el('div', { 'class': 'wn-le-style-row' });
            dirRow.appendChild(segmented('flex-direction', [['column', ICON_DOWN, 'Vertical'], ['row', ICON_RIGHT, 'Horizontal']], column ? 'column' : 'row', function (v) {
                setProp('flex-direction', v);
                renderStyle();
            }));
            var wrapOn = (authored('flex-wrap') || cs.flexWrap) === 'wrap';
            var wrapBtn = el('button', { type: 'button', 'class': 'wn-le-icon-toggle' + (wrapOn ? ' is-on' : ''), title: 'Quebrar linha (wrap)', 'aria-label': 'Quebrar linha', 'data-prop': 'flex-wrap' });
            wrapBtn.innerHTML = ICON_WRAP;
            wrapBtn.addEventListener('click', function () {
                wrapOn = !wrapOn;
                wrapBtn.classList.toggle('is-on', wrapOn);
                setProp('flex-wrap', wrapOn ? 'wrap' : 'nowrap');
            });
            dirRow.appendChild(wrapBtn);
            side.appendChild(dirRow);
        } else {
            side.appendChild(numField('Cols', 'grid-template-columns', {
                unit: '',
                title: 'Número de colunas',
                read: function () {
                    return String((authored('grid-template-columns') || cs.gridTemplateColumns).split(/\s+(?![^(]*\))/).filter(Boolean).length);
                },
                write: function (v) {
                    var n = Math.max(1, parseInt(v, 10) || 1);
                    return 'repeat(' + n + ', minmax(0, 1fr))';
                }
            }));
        }
        side.appendChild(numField('Gap', 'gap', { min: 0, read: function () {
            return authored('gap') || cs.rowGap || '0px';
        } }));

        var top = el('div', { 'class': 'wn-le-flex' });
        top.appendChild(grid);
        top.appendChild(side);
        body.appendChild(top);
    }

    function boxFields(prop, body) {
        var sides = ['top', 'right', 'bottom', 'left'];
        var vals = sides.map(function (s) {
            return authored(prop + '-' + s) || computed(prop + '-' + s);
        });
        var same = vals.every(function (v) {
            return v === vals[0];
        });
        var label = prop === 'padding' ? 'Padding' : 'Margin';
        var wrap = el('div', { 'class': 'wn-le-box' });
        var head = el('div', { 'class': 'wn-le-box-head' });
        head.appendChild(el('span', { 'class': 'wn-le-label' }, label));
        var toggle = el('button', { type: 'button', 'class': 'wn-le-icon-toggle', title: 'Lados separados', 'aria-label': 'Editar lados separados' });
        toggle.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3"/></svg>';
        head.appendChild(toggle);
        wrap.appendChild(head);
        var grid = el('div', { 'class': 'wn-le-box-grid' });
        wrap.appendChild(grid);

        function paint(split) {
            grid.innerHTML = '';
            toggle.classList.toggle('is-on', split);
            if (!split) {
                grid.appendChild(row(
                    numField('↔', prop, { min: prop === 'padding' ? 0 : null, title: label + ' horizontal', props: [prop + '-left', prop + '-right'], read: function () {
                        return vals[1];
                    } }),
                    numField('↕', prop, { min: prop === 'padding' ? 0 : null, title: label + ' vertical', props: [prop + '-top', prop + '-bottom'], read: function () {
                        return vals[0];
                    } })
                ));
                return;
            }
            grid.appendChild(row(numField('T', prop + '-top'), numField('R', prop + '-right')));
            grid.appendChild(row(numField('B', prop + '-bottom'), numField('L', prop + '-left')));
        }
        toggle.addEventListener('click', function () {
            paint(!toggle.classList.contains('is-on'));
        });
        paint(!(same || (vals[0] === vals[2] && vals[1] === vals[3])) || false);
        body.appendChild(wrap);
    }

    function renderSpacingSection() {
        var body = section('Espaçamento');
        boxFields('padding', body);
        boxFields('margin', body);
    }

    function renderTypeSection() {
        var body = section('Tipografia');
        body.appendChild(row(
            numField('Tam', 'font-size', { min: 0, title: 'Tamanho da letra' }),
            selectField('', 'font-weight', [['300', 'Light'], ['400', 'Regular'], ['500', 'Medium'], ['600', 'Semibold'], ['700', 'Bold'], ['800', 'Extrabold']])
        ));
        body.appendChild(row(
            numField('Linha', 'line-height', { unit: '', step: 0.1, title: 'Altura da linha', read: function () {
                var a = authored('line-height');
                if (a) {
                    return a;
                }
                var lh = parseFloat(computed('line-height'));
                var fs = parseFloat(computed('font-size'));
                return lh && fs ? String(round(lh / fs)) : 'normal';
            } }),
            numField('Letra', 'letter-spacing', { step: 0.1, title: 'Espaçamento entre letras', read: function () {
                var a = authored('letter-spacing') || computed('letter-spacing');
                return a === 'normal' ? '0px' : a;
            } })
        ));
        var align = authored('text-align') || computed('text-align');
        align = align === 'start' ? 'left' : (align === 'end' ? 'right' : align);
        body.appendChild(segmented('text-align', [['left', 'Esq.', 'Alinhar à esquerda'], ['center', 'Centro', 'Centrar'], ['right', 'Dir.', 'Alinhar à direita'], ['justify', 'Just.', 'Justificar']], align));
        body.appendChild(colorField('color'));
    }

    function lineSection(title, prop) {
        var width = authored(prop + '-width') || computed(prop + (prop === 'border' ? '-top-width' : '-width'));
        var style = authored(prop + '-style') || computed(prop + (prop === 'border' ? '-top-style' : '-style'));
        var active = style !== 'none' && parseFloat(width) > 0;
        var body = section(title, {
            active: active,
            onAdd: function () {
                setProp(prop + '-style', 'solid');
                setProp(prop + '-width', '1px');
                setProp(prop + '-color', 'rgba(0, 0, 0, 0.2)');
            },
            onRemove: function () {
                setProp(prop + '-style', 'none');
                setProp(prop + '-width', '0px');
            }
        });
        if (!active) {
            return;
        }
        body.appendChild(row(
            numField('W', prop + '-width', { min: 0, title: 'Espessura', read: function () {
                return width;
            } }),
            selectField('', prop + '-style', [['solid', 'Sólida'], ['dashed', 'Tracejada'], ['dotted', 'Pontilhada'], ['double', 'Dupla']], { read: function () {
                return style;
            } })
        ));
        body.appendChild(colorField(prop + '-color', { read: function () {
            return authored(prop + '-color') || computed(prop + (prop === 'border' ? '-top-color' : '-color'));
        } }));
        if (prop === 'outline') {
            body.appendChild(numField('Offset', 'outline-offset'));
        }
    }

    /* ── Editor de código (Monaco, com o textarea como reserva) ─────── */

    var monacoPromise = null;

    function loadScript(src) {
        return new Promise(function (resolve, reject) {
            var s = document.createElement('script');
            s.src = src;
            s.async = true;
            s.onload = resolve;
            s.onerror = function () {
                reject(new Error('Falha ao carregar ' + src));
            };
            document.head.appendChild(s);
        });
    }

    /**
     * Carrega o Monaco do plugin só na primeira vez que o separador HTML é aberto.
     * O loader AMD é injetado depois de os scripts da página já terem corrido,
     * para não interferir com bibliotecas UMD do tema.
     */
    function ensureMonaco() {
        if (monacoPromise) {
            return monacoPromise;
        }
        if (!CFG.monacoPath) {
            monacoPromise = Promise.reject(new Error('Monaco indisponível'));
            return monacoPromise;
        }

        var path = String(CFG.monacoPath).replace(/\/$/, '');
        var ready = (window.require && window.require.config && window.monaco)
            ? Promise.resolve()
            : (window.require && window.require.config ? Promise.resolve() : loadScript(path + '/loader.js'));

        monacoPromise = ready.then(function () {
            return new Promise(function (resolve, reject) {
                window.require.config({ paths: { vs: path } });
                window.require(['vs/editor/editor.main'], function () {
                    resolve(createMonaco());
                }, reject);
            });
        });

        monacoPromise.catch(function () {
            ui.monacoHost.hidden = true;
            ui.code.hidden = false;
            ui.codeState.textContent = '';
        });

        return monacoPromise;
    }

    function createMonaco() {
        var monaco = window.monaco;
        var editor = monaco.editor.create(ui.monacoHost, {
            value: ui.code.value,
            language: 'html',
            theme: 'vs',
            automaticLayout: true,
            wordWrap: 'on',
            wrappingIndent: 'indent',
            minimap: { enabled: false },
            fontSize: 12.5,
            lineHeight: 20,
            fontFamily: "'Fira Code', 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace",
            tabSize: 2,
            insertSpaces: true,
            lineNumbers: 'on',
            lineNumbersMinChars: 3,
            folding: true,
            glyphMargin: false,
            renderLineHighlight: 'line',
            scrollBeyondLastLine: false,
            fixedOverflowWidgets: true,
            contextmenu: false,
            padding: { top: 8, bottom: 8 },
            scrollbar: { verticalScrollbarSize: 9, horizontalScrollbarSize: 9, useShadows: false },
            autoClosingTags: true,
            formatOnPaste: false
        });

        // Quebras de linha \n, como o textarea (evita \r\n ao formatar no Windows).
        editor.getModel().setEOL(monaco.editor.EndOfLineSequence.LF);

        editor.onDidChangeModelContent(function () {
            if (state.syncingMonaco) {
                return;
            }
            ui.code.value = editor.getValue();
            onCodeInput();
        });

        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, function () {
            save();
        });

        state.monaco = editor;
        ui.format.hidden = false;
        return editor;
    }

    /** Mostra o editor com o HTML atual (o textarea continua a ser a fonte de verdade). */
    function showCodeEditor() {
        if (!CFG.monacoPath) {
            return;
        }

        if (!state.monaco) {
            ui.code.hidden = true;
            ui.monacoHost.hidden = false;
            ui.codeState.textContent = 'A carregar editor…';
        }

        ensureMonaco()
            .then(function (editor) {
                ui.codeState.textContent = '';
                ui.code.hidden = true;
                ui.monacoHost.hidden = false;
                if (editor.getValue() !== ui.code.value) {
                    state.syncingMonaco = true;
                    editor.setValue(ui.code.value);
                    state.syncingMonaco = false;
                }
                editor.layout();
                if (state.tab === 'html' && state.panelOpen) {
                    editor.focus();
                }
            })
            .catch(function () {
                // Fica o textarea simples.
            });
    }

    function formatCode() {
        if (!state.monaco) {
            return;
        }
        var action = state.monaco.getAction('editor.action.formatDocument');
        if (action) {
            action.run();
        }
    }

    function isTextual(el) {
        if (!/\S/.test(el.textContent || '')) {
            return false;
        }
        var all = el.getElementsByTagName('*');
        for (var i = 0; i < all.length; i++) {
            if (INLINE_TAGS.indexOf(all[i].tagName.toUpperCase()) === -1) {
                return false;
            }
        }
        return true;
    }

    function kindOf(el) {
        var tag = el.tagName.toUpperCase();
        if (tag === 'IMG') {
            return 'image';
        }
        if (tag === 'A') {
            return 'link';
        }
        if (tag === 'BUTTON') {
            return 'button';
        }
        if (tag === 'INPUT' && /^(submit|button|reset)$/i.test(el.type || '')) {
            return 'input-button';
        }
        if (['UL', 'OL', 'TABLE', 'SVG', 'svg', 'VIDEO', 'SELECT', 'FORM', 'INPUT', 'TEXTAREA'].indexOf(el.tagName) === -1 && isTextual(el)) {
            return 'text';
        }
        if (isRichBlock(el)) {
            return 'richtext';
        }
        return 'container';
    }

    /** Lê o HTML atual como um elemento destacado (modelo do formulário). */
    function getModel() {
        var frag = parseFragment(ui.code.value);
        var model = null;
        for (var i = 0; i < frag.childNodes.length; i++) {
            var node = frag.childNodes[i];
            if (node.nodeType === 1) {
                if (model) {
                    return null;
                }
                model = node;
            } else if (node.nodeType === 3 && /\S/.test(node.nodeValue)) {
                return null;
            }
        }
        return model;
    }

    function commitModel(model) {
        ui.code.value = model.outerHTML;
        onCodeInput();
    }

    function stripEvents(root) {
        var all = root.querySelectorAll('*');
        for (var i = 0; i < all.length; i++) {
            for (var j = all[i].attributes.length - 1; j >= 0; j--) {
                var name = all[i].attributes[j].name;
                if (/^on/i.test(name)) {
                    all[i].removeAttribute(name);
                }
            }
        }
    }

    function el(tag, attrs, text) {
        var node = document.createElement(tag);
        if (attrs) {
            for (var key in attrs) {
                if (Object.prototype.hasOwnProperty.call(attrs, key)) {
                    node.setAttribute(key, attrs[key]);
                }
            }
        }
        if (text) {
            node.textContent = text;
        }
        return node;
    }

    var fieldSeq = 0;

    function addField(label, control, hint, parent) {
        var id = control.id || ('wn-le-f' + (++fieldSeq));
        var target = control.matches('input, textarea, select') ? control : control.querySelector('input, textarea, [contenteditable]');
        if (target && !target.id) {
            target.id = id;
        }

        var wrap = el('div', { 'class': 'wn-le-field' });
        var lab = el('label', { 'class': 'wn-le-label', 'for': target ? target.id : id }, label);
        wrap.appendChild(lab);
        wrap.appendChild(control);
        if (hint) {
            wrap.appendChild(el('p', { 'class': 'wn-le-hint' }, hint));
        }
        (parent || ui.form).appendChild(wrap);
        return wrap;
    }

    function textInput(value, onInput, attrs) {
        var input = el('input', Object.assign({ type: 'text', 'class': 'wn-le-input', autocomplete: 'off', spellcheck: 'false' }, attrs || {}));
        input.value = value || '';
        input.addEventListener('input', function () {
            onInput(input.value);
        });
        return input;
    }

    /** Campo de texto com negrito/itálico, que mantém as tags inline do elemento. */
    /* ── Editor de texto rico (textos longos e blocos com parágrafos) ── */

    var BLOCK_TEXT_TAGS = ['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'HR'];
    var RICH_ALLOWED = { STRONG: 1, EM: 1, U: 1, S: 1, A: 1, BR: 1, P: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, UL: 1, OL: 1, LI: 1, BLOCKQUOTE: 1, CODE: 1, SUB: 1, SUP: 1, MARK: 1, SMALL: 1, HR: 1 };
    var RICH_RENAME = { B: 'STRONG', I: 'EM', STRIKE: 'S', DEL: 'S', H1: 'H2' };

    /** Bloco com parágrafos/títulos/listas (e só texto formatado lá dentro). */
    function isRichBlock(el) {
        if (['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'A', 'BUTTON', 'SPAN', 'LABEL', 'UL', 'OL', 'TABLE', 'FORM', 'SELECT', 'TEXTAREA'].indexOf(el.tagName.toUpperCase()) !== -1) {
            return false;
        }
        if (!/\S/.test(el.textContent || '')) {
            return false;
        }
        var hasBlock = false;
        var all = el.getElementsByTagName('*');
        for (var i = 0; i < all.length; i++) {
            var tag = all[i].tagName.toUpperCase();
            if (BLOCK_TEXT_TAGS.indexOf(tag) !== -1) {
                hasBlock = true;
            } else if (INLINE_TAGS.indexOf(tag) === -1) {
                return false;
            }
        }
        return hasBlock;
    }

    function isLongText(el) {
        var text = (el.textContent || '').trim();
        return text.length > 220 || !!el.querySelector('br');
    }

    /**
     * Limpa o HTML produzido pelo contenteditable: só tags de texto, sem
     * estilos inline nem classes; <b>/<i> passam a <strong>/<em>; <div>s
     * viram parágrafos (modo blocos) ou quebras de linha (modo inline).
     */
    function cleanRichHTML(html, blocks) {
        var tpl = document.createElement('template');
        tpl.innerHTML = html;

        function walk(parent) {
            var nodes = Array.prototype.slice.call(parent.childNodes);
            nodes.forEach(function (node) {
                if (node.nodeType === 8) {
                    node.remove();
                    return;
                }
                if (node.nodeType !== 1) {
                    return;
                }
                if (/^(SCRIPT|STYLE|TEMPLATE|IFRAME|OBJECT|EMBED|NOSCRIPT|META|LINK|TITLE|SVG|IMG|VIDEO|AUDIO|CANVAS|INPUT|BUTTON|SELECT|TEXTAREA)$/i.test(node.tagName)) {
                    node.remove();
                    return;
                }
                walk(node);

                var tag = node.tagName.toUpperCase();
                if (tag === 'DIV') {
                    tag = blocks ? 'P' : '';
                    if (!blocks) {
                        if (node.previousSibling) {
                            node.parentNode.insertBefore(document.createElement('br'), node);
                        }
                        unwrap(node);
                        return;
                    }
                }
                tag = RICH_RENAME[tag] || tag;
                if (!blocks && BLOCK_TEXT_TAGS.indexOf(tag) !== -1 && tag !== 'HR') {
                    if (node.previousSibling) {
                        node.parentNode.insertBefore(document.createElement('br'), node);
                    }
                    unwrap(node);
                    return;
                }
                if (!RICH_ALLOWED[tag]) {
                    unwrap(node);
                    return;
                }

                var target = node;
                if (tag !== node.tagName.toUpperCase()) {
                    target = document.createElement(tag.toLowerCase());
                    while (node.firstChild) {
                        target.appendChild(node.firstChild);
                    }
                    node.parentNode.replaceChild(target, node);
                }
                for (var i = target.attributes.length - 1; i >= 0; i--) {
                    var name = target.attributes[i].name;
                    var keep = tag === 'A' && (name === 'href' || name === 'target' || name === 'rel' || name === 'title');
                    if (!keep) {
                        target.removeAttribute(name);
                    }
                }
                if (tag === 'A' && /^\s*javascript:/i.test(target.getAttribute('href') || '')) {
                    target.removeAttribute('href');
                }
            });
        }

        function unwrap(node) {
            while (node.firstChild) {
                node.parentNode.insertBefore(node.firstChild, node);
            }
            node.remove();
        }

        walk(tpl.content);

        // Texto solto entre blocos passa a parágrafo; parágrafos vazios saem.
        if (blocks) {
            var loose = null;
            Array.prototype.slice.call(tpl.content.childNodes).forEach(function (node) {
                var isBlock = node.nodeType === 1 && BLOCK_TEXT_TAGS.indexOf(node.tagName.toUpperCase()) !== -1;
                if (isBlock) {
                    loose = null;
                    return;
                }
                if (node.nodeType === 3 && !/\S/.test(node.nodeValue)) {
                    return;
                }
                if (node.nodeType === 1 && node.tagName === 'BR' && !loose) {
                    node.remove();
                    return;
                }
                if (!loose) {
                    loose = document.createElement('p');
                    node.parentNode.insertBefore(loose, node);
                }
                loose.appendChild(node);
            });
            Array.prototype.forEach.call(tpl.content.querySelectorAll('p, h2, h3, h4, h5, h6, li'), function (b) {
                if (!/\S/.test(b.textContent) && !b.querySelector('br, hr')) {
                    b.remove();
                }
            });
        }

        return tpl.innerHTML.replace(/<br>(\s*)$/, '$1');
    }

    function richPasteHTML(e, blocks) {
        var data = e.clipboardData || window.clipboardData;
        var html = data.getData('text/html');
        if (html) {
            return cleanRichHTML(html.replace(/<!--StartFragment-->|<!--EndFragment-->/g, ''), blocks);
        }
        var text = data.getData('text/plain') || '';
        var esc = escHtml(text);
        if (!blocks) {
            return esc.replace(/\r?\n/g, '<br>');
        }
        return esc.split(/\r?\n\s*\r?\n/).map(function (para) {
            return '<p>' + para.replace(/\r?\n/g, '<br>') + '</p>';
        }).join('');
    }

    var RICH_ICONS = {
        bold: '<b>B</b>',
        italic: '<i>I</i>',
        underline: '<u>U</u>',
        strikeThrough: '<s>S</s>',
        link: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M6.5 9.5a3 3 0 0 0 4.2 0l2.1-2.1a3 3 0 0 0-4.2-4.2l-.9.9M9.5 6.5a3 3 0 0 0-4.2 0L3.2 8.6a3 3 0 0 0 4.2 4.2l.9-.9"/></svg>',
        ul: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M6 4h8M6 8h8M6 12h8"/><circle cx="2.5" cy="4" r=".9" fill="currentColor"/><circle cx="2.5" cy="8" r=".9" fill="currentColor"/><circle cx="2.5" cy="12" r=".9" fill="currentColor"/></svg>',
        ol: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M6.5 4h7.5M6.5 8h7.5M6.5 12h7.5"/><path d="M2 3l1-.5V6M1.8 9.2c.3-.5 1.7-.6 1.7.3 0 .7-1.7 1.4-1.7 2h1.8" stroke-width="1.1"/></svg>',
        quote: '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="M3 9.5C3 7 4.3 5 6.5 4l.5.9C5.7 5.6 5 6.6 5 7.6h1.5V11H3V9.5zm6 0C9 7 10.3 5 12.5 4l.5.9c-1.3.7-2 1.7-2 2.7h1.5V11H9V9.5z"/></svg>',
        clear: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 3h8M8 3l-2.5 10M10 10l4 4M14 10l-4 4"/></svg>',
        undo: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3 2 6l3 3"/><path d="M2 6h7.5a4 4 0 0 1 0 8H7"/></svg>',
        redo: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m11 3 3 3-3 3"/><path d="M14 6H6.5a4 4 0 0 0 0 8H9"/></svg>',
        expand: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M10 2h4v4M6 14H2v-4M14 2 9.5 6.5M2 14l4.5-4.5"/></svg>',
        collapse: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M13 7H9V3M3 9h4v4M9 7l5-5M7 9l-5 5"/></svg>'
    };

    /**
     * Editor rico. `blocks: true` permite parágrafos, títulos, listas e
     * citações (o elemento é um contentor); senão só formatação inline e
     * quebras de linha (o elemento é um <p>, <h2>…).
     */
    function richEditor(model, onChange, opts) {
        opts = opts || {};
        var blocks = !!opts.blocks;
        var wrap = el('div', { 'class': 'wn-le-rte' + (blocks ? ' is-blocks' : '') });
        var bar = el('div', { 'class': 'wn-le-rte-bar', role: 'toolbar', 'aria-label': 'Formatação' });
        var box = el('div', { 'class': 'wn-le-rte-box wn-le-rich', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', spellcheck: 'true' });
        var linkRow = el('div', { 'class': 'wn-le-rte-link', hidden: '' });
        var foot = el('div', { 'class': 'wn-le-rte-foot' });
        var count = el('span', { 'class': 'wn-le-rte-count' });

        var copy = model.cloneNode(true);
        stripEvents(copy);
        box.innerHTML = copy.innerHTML;

        var savedRange = null;
        var buttons = {};
        var formatSel = null;

        function emit() {
            onChange(cleanRichHTML(box.innerHTML, blocks));
            updateCount();
        }

        function updateCount() {
            var words = (box.textContent || '').trim().split(/\s+/).filter(Boolean).length;
            count.textContent = words === 1 ? '1 palavra' : words + ' palavras';
        }

        function saveRange() {
            var sel = window.getSelection();
            if (sel.rangeCount && box.contains(sel.anchorNode)) {
                savedRange = sel.getRangeAt(0).cloneRange();
            }
        }

        function restoreRange() {
            box.focus();
            if (savedRange) {
                var sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(savedRange);
            }
        }

        function exec(cmd, value) {
            restoreRange();
            document.execCommand('styleWithCSS', false, false);
            document.execCommand(cmd, false, value == null ? null : value);
            saveRange();
            emit();
            refreshState();
        }

        function tool(name, label, run) {
            var b = el('button', { type: 'button', 'class': 'wn-le-rte-btn', title: label, 'aria-label': label });
            b.innerHTML = RICH_ICONS[name];
            b.addEventListener('mousedown', function (e) {
                e.preventDefault();
            });
            b.addEventListener('click', run);
            bar.appendChild(b);
            buttons[name] = b;
            return b;
        }

        function sep() {
            bar.appendChild(el('span', { 'class': 'wn-le-rte-sep' }));
        }

        if (blocks) {
            formatSel = el('select', { 'class': 'wn-le-rte-format', title: 'Estilo do parágrafo', 'aria-label': 'Estilo do parágrafo' });
            [['p', 'Parágrafo'], ['h2', 'Título 2'], ['h3', 'Título 3'], ['h4', 'Título 4'], ['blockquote', 'Citação']].forEach(function (o) {
                formatSel.appendChild(el('option', { value: o[0] }, o[1]));
            });
            formatSel.addEventListener('mousedown', saveRange);
            formatSel.addEventListener('change', function () {
                exec('formatBlock', '<' + formatSel.value + '>');
            });
            bar.appendChild(formatSel);
            sep();
        }

        tool('bold', 'Negrito (Ctrl+B)', function () {
            exec('bold');
        });
        tool('italic', 'Itálico (Ctrl+I)', function () {
            exec('italic');
        });
        tool('underline', 'Sublinhado (Ctrl+U)', function () {
            exec('underline');
        });
        tool('strikeThrough', 'Riscado', function () {
            exec('strikeThrough');
        });
        sep();
        tool('link', 'Link (Ctrl+K)', openLink);
        if (blocks) {
            tool('ul', 'Lista com marcadores', function () {
                exec('insertUnorderedList');
            });
            tool('ol', 'Lista numerada', function () {
                exec('insertOrderedList');
            });
            tool('quote', 'Citação', function () {
                exec('formatBlock', document.queryCommandValue('formatBlock').toLowerCase() === 'blockquote' ? '<p>' : '<blockquote>');
            });
        }
        tool('clear', 'Limpar formatação', function () {
            exec('removeFormat');
            exec('unlink');
            if (blocks) {
                exec('formatBlock', '<p>');
            }
        });
        sep();
        tool('undo', 'Desfazer (Ctrl+Z)', function () {
            exec('undo');
        });
        tool('redo', 'Refazer (Ctrl+Shift+Z)', function () {
            exec('redo');
        });
        bar.appendChild(el('span', { 'class': 'wn-le-rte-spacer' }));
        var expand = tool('expand', 'Expandir editor', function () {
            var on = !wrap.classList.contains('is-expanded');
            wrap.classList.toggle('is-expanded', on);
            ui.root.classList.toggle('is-rte-expanded', on);
            expand.innerHTML = RICH_ICONS[on ? 'collapse' : 'expand'];
            expand.title = on ? 'Reduzir editor' : 'Expandir editor';
            box.focus();
        });

        /* Link: mini-barra com URL, nova aba, aplicar/remover. */
        var urlInput = el('input', { type: 'url', 'class': 'wn-le-input', placeholder: 'https://… ou /pagina', autocomplete: 'off', spellcheck: 'false' });
        var newTab = el('input', { type: 'checkbox', 'class': 'wn-le-check' });
        var newTabLabel = el('label', { 'class': 'wn-le-check-row' });
        newTabLabel.appendChild(newTab);
        newTabLabel.appendChild(el('span', null, 'Nova aba'));
        var apply = el('button', { type: 'button', 'class': 'wn-le-btn wn-le-btn-primary wn-le-btn-sm' }, 'Aplicar');
        var unlinkBtn = el('button', { type: 'button', 'class': 'wn-le-btn wn-le-btn-sm' }, 'Remover');
        linkRow.appendChild(urlInput);
        var linkActions = el('div', { 'class': 'wn-le-rte-link-actions' });
        linkActions.appendChild(newTabLabel);
        linkActions.appendChild(unlinkBtn);
        linkActions.appendChild(apply);
        linkRow.appendChild(linkActions);

        function currentLink() {
            var sel = window.getSelection();
            var node = savedRange ? savedRange.commonAncestorContainer : (sel.anchorNode || null);
            while (node && node !== box) {
                if (node.nodeType === 1 && node.tagName === 'A') {
                    return node;
                }
                node = node.parentNode;
            }
            return null;
        }

        function openLink() {
            saveRange();
            var a = currentLink();
            if (!a && (!savedRange || savedRange.collapsed)) {
                showToast('Selecione o texto que quer transformar em link.', 'info');
                return;
            }
            urlInput.value = a ? a.getAttribute('href') || '' : '';
            newTab.checked = !!(a && a.getAttribute('target') === '_blank');
            unlinkBtn.hidden = !a;
            linkRow.hidden = false;
            urlInput.focus();
        }

        function applyLink() {
            var url = urlInput.value.trim();
            if (!url) {
                linkRow.hidden = true;
                return;
            }
            if (/^\s*javascript:/i.test(url)) {
                showToast('Endereço inválido.', 'warning');
                return;
            }
            var a = currentLink();
            if (a) {
                a.setAttribute('href', url);
            } else {
                exec('createLink', url);
                a = currentLink();
            }
            if (a) {
                if (newTab.checked) {
                    a.setAttribute('target', '_blank');
                    a.setAttribute('rel', 'noopener');
                } else {
                    a.removeAttribute('target');
                    a.removeAttribute('rel');
                }
            }
            linkRow.hidden = true;
            emit();
            box.focus();
        }

        apply.addEventListener('click', applyLink);
        unlinkBtn.addEventListener('click', function () {
            var a = currentLink();
            if (a) {
                var range = document.createRange();
                range.selectNodeContents(a);
                savedRange = range;
            }
            exec('unlink');
            linkRow.hidden = true;
        });
        urlInput.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') {
                e.preventDefault();
                applyLink();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                linkRow.hidden = true;
                restoreRange();
            }
        });

        function refreshState() {
            ['bold', 'italic', 'underline', 'strikeThrough'].forEach(function (cmd) {
                var on = false;
                try {
                    on = document.queryCommandState(cmd);
                } catch (e) {
                    on = false;
                }
                buttons[cmd].classList.toggle('is-on', on);
            });
            buttons.link.classList.toggle('is-on', !!currentLinkLive());
            if (blocks) {
                var fmt = '';
                try {
                    fmt = String(document.queryCommandValue('formatBlock') || '').toLowerCase();
                } catch (e) {
                    fmt = '';
                }
                buttons.ul.classList.toggle('is-on', document.queryCommandState('insertUnorderedList'));
                buttons.ol.classList.toggle('is-on', document.queryCommandState('insertOrderedList'));
                buttons.quote.classList.toggle('is-on', fmt === 'blockquote');
                formatSel.value = ['h2', 'h3', 'h4', 'blockquote'].indexOf(fmt) !== -1 ? fmt : 'p';
            }
        }

        function currentLinkLive() {
            var sel = window.getSelection();
            var node = sel.anchorNode;
            while (node && node !== box) {
                if (node.nodeType === 1 && node.tagName === 'A') {
                    return node;
                }
                node = node.parentNode;
            }
            return null;
        }

        function onSelection() {
            // O editor saiu do DOM (novo formulário): deixa de ouvir.
            if (!document.contains(wrap)) {
                document.removeEventListener('selectionchange', onSelection);
                return;
            }
            var sel = window.getSelection();
            if (sel.anchorNode && box.contains(sel.anchorNode)) {
                saveRange();
                refreshState();
            }
        }
        document.addEventListener('selectionchange', onSelection);

        box.addEventListener('focus', function () {
            if (blocks) {
                document.execCommand('defaultParagraphSeparator', false, 'p');
            }
        });
        box.addEventListener('input', emit);
        box.addEventListener('paste', function (e) {
            e.preventDefault();
            document.execCommand('insertHTML', false, richPasteHTML(e, blocks));
            emit();
        });
        box.addEventListener('keydown', function (e) {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                openLink();
                return;
            }
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'u') {
                e.preventDefault();
                exec('underline');
                return;
            }
            if (e.key === 'Escape' && wrap.classList.contains('is-expanded')) {
                e.preventDefault();
                e.stopPropagation();
                expand.click();
                return;
            }
            if (!blocks && e.key === 'Enter' && !e.shiftKey) {
                // Num <p>/<h2> não há parágrafos novos: Enter faz quebra de linha.
                e.preventDefault();
                document.execCommand('insertLineBreak');
            }
        });

        updateCount();
        foot.appendChild(el('span', { 'class': 'wn-le-hint' }, blocks
            ? 'Enter cria um parágrafo · Shift+Enter quebra a linha · Ctrl+K link'
            : 'Enter quebra a linha · Ctrl+K link'));
        foot.appendChild(count);

        wrap.appendChild(bar);
        wrap.appendChild(linkRow);
        wrap.appendChild(box);
        wrap.appendChild(foot);
        return wrap;
    }

    function richInput(model, onChange) {
        var wrap = el('div', { 'class': 'wn-le-rich-wrap' });
        var bar = el('div', { 'class': 'wn-le-rich-bar' });
        var box = el('div', { 'class': 'wn-le-rich', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true' });

        var copy = model.cloneNode(true);
        stripEvents(copy);
        box.innerHTML = copy.innerHTML;

        [['bold', 'B', 'Negrito (Ctrl+B)'], ['italic', 'I', 'Itálico (Ctrl+I)']].forEach(function (cmd) {
            var b = el('button', { type: 'button', 'class': 'wn-le-rich-btn is-' + cmd[0], title: cmd[2], 'aria-label': cmd[2] }, cmd[1]);
            b.addEventListener('mousedown', function (e) {
                e.preventDefault();
            });
            b.addEventListener('click', function () {
                box.focus();
                document.execCommand(cmd[0]);
                onChange(box.innerHTML);
            });
            bar.appendChild(b);
        });

        box.addEventListener('input', function () {
            onChange(box.innerHTML);
        });
        box.addEventListener('paste', function (e) {
            e.preventDefault();
            var text = (e.clipboardData || window.clipboardData).getData('text/plain');
            document.execCommand('insertText', false, text);
        });
        box.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' && !e.shiftKey) {
                // Enter criaria <div>s dentro do texto; Shift+Enter insere <br>.
                e.preventDefault();
                document.execCommand('insertLineBreak');
            }
        });

        wrap.appendChild(bar);
        wrap.appendChild(box);
        return wrap;
    }

    function renderForm() {
        ui.form.innerHTML = '';
        if (!state.panelOpen && !state.selected) {
            return;
        }

        var model = getModel();
        if (!model) {
            ui.form.appendChild(el('div', { 'class': 'wn-le-empty' }, 'O HTML tem vários elementos no mesmo nível. Edite-o no separador HTML.'));
            return;
        }

        var help = ui.root.querySelector('.wn-le-help');
        if (help) {
            help.textContent = state.postBinding && state.postBinding.field
                ? 'Este conteúdo é guardado no próprio post do WordPress. Para alterar só o HTML desta página, use o separador HTML.'
                : 'As alterações são guardadas para esta página e aplicadas a todos os visitantes. Scripts, iframes e atributos de evento são removidos por segurança.';
        }

        // Lista de posts (a própria lista ou um dos seus itens).
        if (state.list) {
            renderListSection(state.list);
            if (state.list.el === state.selected) {
                return;
            }
        }

        // Elemento ligado a um post: edita os dados reais em vez de criar um patch.
        if (state.postBinding) {
            renderPostSection(state.postBinding);
            if (state.postBinding.field) {
                return;
            }
        }

        var kind = kindOf(model);
        var title = {
            text: 'Texto',
            richtext: 'Texto rico',
            link: 'Link',
            button: 'Botão',
            'input-button': 'Botão',
            image: 'Imagem',
            container: 'Bloco'
        }[kind];
        ui.form.appendChild(el('div', { 'class': 'wn-le-kind' }, title + ' · <' + model.tagName.toLowerCase() + '>'));

        if (kind === 'text' && isLongText(model)) {
            addField('Texto', richEditor(model, function (html) {
                model.innerHTML = html;
                commitModel(model);
            }));
        } else if (kind === 'text') {
            addField('Texto', richInput(model, function (html) {
                model.innerHTML = html;
                commitModel(model);
            }), 'Shift+Enter para quebra de linha.');
        } else if (kind === 'richtext') {
            addField('Conteúdo', richEditor(model, function (html) {
                model.innerHTML = html;
                commitModel(model);
            }, { blocks: true }));
        } else if (kind === 'link') {
            renderLinkForm(model);
        } else if (kind === 'button') {
            addField('Texto do botão', richInput(model, function (html) {
                model.innerHTML = html;
                commitModel(model);
            }));
        } else if (kind === 'input-button') {
            addField('Texto do botão', textInput(model.value || model.getAttribute('value'), function (v) {
                model.setAttribute('value', v);
                commitModel(model);
            }));
        } else if (kind === 'image') {
            renderImageForm(model);
        } else if (isGallery(model)) {
            renderGalleryForm(model);
            return;
        } else {
            renderContainerForm();
            return;
        }

        addField('Classes CSS', textInput(model.getAttribute('class'), function (v) {
            if (v.trim()) {
                model.setAttribute('class', v.trim());
            } else {
                model.removeAttribute('class');
            }
            commitModel(model);
        }, { placeholder: 'ex.: btn btn--primary' }));
    }

    function renderLinkForm(model) {
        addField('Texto', richInput(model, function (html) {
            model.innerHTML = html;
            commitModel(model);
        }));

        var listId = 'wn-le-pages-' + (++fieldSeq);
        var datalist = el('datalist', { id: listId });
        var url = textInput(model.getAttribute('href'), function (v) {
            model.setAttribute('href', v.trim());
            commitModel(model);
            searchPages(v, datalist);
        }, { list: listId, placeholder: 'https://… ou pesquise uma página', inputmode: 'url' });

        var box = el('div');
        box.appendChild(url);
        box.appendChild(datalist);
        addField('Link (URL)', box, 'Escreva parte do título para sugerir páginas e posts do site.');

        var check = el('input', { type: 'checkbox', 'class': 'wn-le-check' });
        check.checked = model.getAttribute('target') === '_blank';
        check.addEventListener('change', function () {
            var rel = (model.getAttribute('rel') || '').split(/\s+/).filter(Boolean);
            if (check.checked) {
                model.setAttribute('target', '_blank');
                if (rel.indexOf('noopener') === -1) {
                    rel.push('noopener');
                }
            } else {
                model.removeAttribute('target');
                rel = rel.filter(function (r) {
                    return r !== 'noopener' && r !== 'noreferrer';
                });
            }
            if (rel.length) {
                model.setAttribute('rel', rel.join(' '));
            } else {
                model.removeAttribute('rel');
            }
            commitModel(model);
        });
        var label = el('label', { 'class': 'wn-le-check-row' });
        label.appendChild(check);
        label.appendChild(document.createTextNode(' Abrir numa nova aba'));
        ui.form.appendChild(label);
    }

    function searchPages(query, datalist) {
        if (state.searchTimer) {
            window.clearTimeout(state.searchTimer);
        }
        query = (query || '').trim();
        if (!CFG.searchUrl || query.length < 2 || /^(https?:|\/|#|mailto:|tel:)/i.test(query)) {
            return;
        }
        state.searchTimer = window.setTimeout(function () {
            var sep = CFG.searchUrl.indexOf('?') === -1 ? '?' : '&';
            fetch(CFG.searchUrl + sep + 'per_page=8&search=' + encodeURIComponent(query), {
                credentials: 'same-origin',
                headers: { 'X-WP-Nonce': CFG.restNonce || '' }
            })
                .then(function (r) {
                    return r.ok ? r.json() : [];
                })
                .then(function (items) {
                    datalist.innerHTML = '';
                    (items || []).forEach(function (item) {
                        if (!item || !item.url) {
                            return;
                        }
                        var opt = document.createElement('option');
                        opt.value = item.url;
                        opt.label = item.title || item.url;
                        datalist.appendChild(opt);
                    });
                })
                .catch(function () {});
        }, 250);
    }

    function attachmentId(model) {
        var m = /(?:^|\s)wp-image-(\d+)(?:\s|$)/.exec(model.getAttribute('class') || '');
        return m ? parseInt(m[1], 10) : 0;
    }

    /* ── Média: envio de ficheiros e dropzone ───────────────────────── */

    var ICON_UPLOAD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="1.6"/><path d="m21 15-4.5-4.5L7 20"/></svg>';

    function hasMediaLibrary() {
        return !!(CFG.canMedia && window.wp && window.wp.media);
    }

    function canUpload() {
        return !!(CFG.mediaUrl && CFG.restNonce && window.FormData);
    }

    function formatBytes(bytes) {
        return bytes >= 1048576 ? (bytes / 1048576).toFixed(1).replace('.0', '') + ' MB' : Math.round(bytes / 1024) + ' KB';
    }

    /** Envia um ficheiro para a Biblioteca de Média (REST /wp/v2/media). */
    function uploadFile(file, onProgress) {
        return new Promise(function (resolve, reject) {
            if (CFG.maxUpload && file.size > CFG.maxUpload) {
                reject(new Error('"' + file.name + '" excede o limite de ' + formatBytes(CFG.maxUpload) + '.'));
                return;
            }

            var form = new FormData();
            form.append('file', file, file.name);

            var xhr = new XMLHttpRequest();
            xhr.open('POST', CFG.mediaUrl);
            xhr.setRequestHeader('X-WP-Nonce', CFG.restNonce);
            xhr.withCredentials = true;

            if (xhr.upload && onProgress) {
                xhr.upload.addEventListener('progress', function (e) {
                    if (e.lengthComputable) {
                        onProgress(e.loaded / e.total);
                    }
                });
            }

            xhr.onload = function () {
                var json = null;
                try {
                    json = JSON.parse(xhr.responseText);
                } catch (e) {
                    json = null;
                }
                if (xhr.status >= 200 && xhr.status < 300 && json && json.id) {
                    var sizes = (json.media_details && json.media_details.sizes) || {};
                    var size = sizes.large || sizes.full || null;
                    resolve({
                        id: json.id,
                        url: size ? size.source_url : json.source_url,
                        full: json.source_url,
                        alt: json.alt_text || '',
                        width: size ? size.width : (json.media_details && json.media_details.width),
                        height: size ? size.height : (json.media_details && json.media_details.height)
                    });
                } else {
                    reject(new Error(json && json.message ? json.message : 'Não foi possível enviar "' + file.name + '".'));
                }
            };
            xhr.onerror = function () {
                reject(new Error('Falha de rede ao enviar "' + file.name + '".'));
            };
            xhr.send(form);
        });
    }

    /**
     * Zona para imagens: arrastar ficheiros envia-os para a Biblioteca de Média;
     * clicar (ou Enter) abre a biblioteca. `onPick(lista)` recebe os anexos.
     */
    function makeDropTarget(target, multiple, onPick, status) {
        var depth = 0;

        function setOver(on) {
            target.classList.toggle('is-over', on);
        }

        target.addEventListener('dragenter', function (e) {
            if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') === -1) {
                return;
            }
            e.preventDefault();
            depth++;
            setOver(true);
        });
        target.addEventListener('dragover', function (e) {
            if (target.classList.contains('is-over')) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
            }
        });
        target.addEventListener('dragleave', function () {
            depth = Math.max(0, depth - 1);
            if (!depth) {
                setOver(false);
            }
        });
        target.addEventListener('drop', function (e) {
            e.preventDefault();
            depth = 0;
            setOver(false);
            var files = Array.prototype.filter.call(e.dataTransfer.files || [], function (f) {
                return /^image\//.test(f.type);
            });
            if (!files.length) {
                showToast('Arraste ficheiros de imagem (JPG, PNG, WebP, GIF…).', 'warning');
                return;
            }
            if (!canUpload()) {
                showToast('Sem permissão para enviar ficheiros. Use a Biblioteca de Média.', 'warning', 5000);
                return;
            }
            if (!multiple) {
                files = files.slice(0, 1);
            }
            uploadMany(files, target, status).then(function (list) {
                if (list.length) {
                    onPick(list);
                }
            });
        });
    }

    function uploadMany(files, target, status) {
        var done = [];
        target.classList.add('is-uploading');

        return files.reduce(function (chain, file, index) {
            return chain.then(function () {
                status(files.length > 1 ? 'A enviar ' + (index + 1) + ' de ' + files.length + '…' : 'A enviar ' + file.name + '…', 0);
                return uploadFile(file, function (p) {
                    status(null, p);
                })
                    .then(function (att) {
                        done.push(att);
                    })
                    .catch(function (error) {
                        showToast(error.message, 'error', 6000);
                    });
            });
        }, Promise.resolve()).then(function () {
            target.classList.remove('is-uploading');
            status('', 0);
            if (done.length) {
                showToast(done.length === 1 ? 'Imagem enviada para a Biblioteca de Média.' : done.length + ' imagens enviadas.', 'success');
            }
            return done;
        });
    }

    function statusBar(host) {
        var text = el('span', { 'class': 'wn-le-drop-status' });
        var bar = el('span', { 'class': 'wn-le-drop-progress' });
        var fill = el('span');
        bar.appendChild(fill);
        host.appendChild(text);
        host.appendChild(bar);
        return function (message, progress) {
            if (message !== null) {
                text.textContent = message || '';
            }
            fill.style.width = Math.round((progress || 0) * 100) + '%';
        };
    }

    function dropzone(multiple, onPick, compact) {
        var zone = el('div', { 'class': 'wn-le-drop' + (compact ? ' is-compact' : ''), role: 'button', tabindex: '0' });
        var icon = el('span', { 'class': 'wn-le-drop-icon' });
        icon.innerHTML = ICON_UPLOAD;
        zone.appendChild(icon);

        var copy = el('span', { 'class': 'wn-le-drop-copy' });
        var title = canUpload()
            ? (multiple ? 'Arraste imagens para aqui' : 'Arraste uma imagem para aqui')
            : (multiple ? 'Adicionar imagens' : 'Escolher imagem');
        copy.appendChild(el('strong', null, title));
        if (hasMediaLibrary()) {
            copy.appendChild(el('span', null, canUpload() ? 'ou clique para abrir a Biblioteca de Média' : 'da Biblioteca de Média'));
        }
        if (canUpload() && CFG.maxUpload) {
            copy.appendChild(el('small', null, 'JPG, PNG, WebP ou GIF · até ' + formatBytes(CFG.maxUpload)));
        }
        zone.appendChild(copy);

        var status = statusBar(zone);

        function open() {
            if (zone.classList.contains('is-uploading')) {
                return;
            }
            if (hasMediaLibrary()) {
                pickImages(multiple, onPick);
            } else if (canUpload()) {
                filePicker(multiple, function (files) {
                    uploadMany(files, zone, status).then(function (list) {
                        if (list.length) {
                            onPick(list);
                        }
                    });
                });
            }
        }

        zone.addEventListener('click', open);
        zone.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                open();
            }
        });
        makeDropTarget(zone, multiple, onPick, status);
        return zone;
    }

    function filePicker(multiple, callback) {
        var input = el('input', { type: 'file', accept: 'image/*' });
        if (multiple) {
            input.multiple = true;
        }
        input.addEventListener('change', function () {
            callback(Array.prototype.slice.call(input.files || []));
        });
        input.click();
    }

    /**
     * Campo de imagem única: vazio mostra a dropzone; com imagem mostra a
     * pré-visualização com "Trocar"/"Remover" (e aceita largar um ficheiro por cima).
     */
    function imageField(value, onChange, opts) {
        opts = opts || {};
        var wrap = el('div', { 'class': 'wn-le-imgfield' });

        function paint(v) {
            wrap.innerHTML = '';
            if (!(v && v.url)) {
                wrap.appendChild(dropzone(false, function (list) {
                    paint(list[0]);
                    onChange(list[0]);
                }));
                return;
            }

            var preview = el('div', { 'class': 'wn-le-imgfield-preview' });
            var img = document.createElement('img');
            img.alt = '';
            img.src = v.url;
            preview.appendChild(img);

            var overlay = el('div', { 'class': 'wn-le-imgfield-actions' });
            var swap = el('button', { type: 'button', 'class': 'wn-le-btn wn-le-btn-primary wn-le-btn-sm' }, 'Trocar');
            swap.addEventListener('click', function () {
                if (hasMediaLibrary()) {
                    pickImages(false, function (list) {
                        paint(list[0]);
                        onChange(list[0]);
                    });
                } else if (canUpload()) {
                    filePicker(false, function (files) {
                        uploadMany(files.slice(0, 1), preview, status).then(function (list) {
                            if (list.length) {
                                paint(list[0]);
                                onChange(list[0]);
                            }
                        });
                    });
                }
            });
            overlay.appendChild(swap);

            if (opts.removable !== false) {
                var remove = el('button', { type: 'button', 'class': 'wn-le-btn wn-le-btn-sm wn-le-btn-ghost-light' }, 'Remover');
                remove.addEventListener('click', function () {
                    paint(null);
                    onChange(null);
                });
                overlay.appendChild(remove);
            }

            preview.appendChild(overlay);
            preview.appendChild(el('span', { 'class': 'wn-le-imgfield-hint' }, canUpload() ? 'Largue um ficheiro aqui para substituir' : ''));
            var status = statusBar(preview);
            makeDropTarget(preview, false, function (list) {
                paint(list[0]);
                onChange(list[0]);
            }, status);

            wrap.appendChild(preview);
        }

        paint(value);
        return wrap;
    }

    /** Aplica um anexo a um <img> (modelo do patch). */
    function applyAttachment(model, att) {
        model.setAttribute('src', att.url);
        model.removeAttribute('srcset');
        model.removeAttribute('sizes');
        if (att.width && att.height) {
            model.setAttribute('width', String(att.width));
            model.setAttribute('height', String(att.height));
        }
        var cls = (model.getAttribute('class') || '').replace(/(?:^|\s)wp-image-\d+(?=\s|$)/g, '').trim();
        model.setAttribute('class', (cls ? cls + ' ' : '') + 'wp-image-' + att.id);
        if (att.alt) {
            model.setAttribute('alt', att.alt);
        }
    }

    function renderImageForm(model) {
        var field = imageField({ url: model.getAttribute('src') }, function (att) {
            if (!att) {
                return;
            }
            applyAttachment(model, att);
            state.altChange = null;
            commitModel(model);
            renderForm();
        }, { removable: false });
        addField('Imagem', field);

        if (model.parentElement === null && state.currentEl && state.currentEl.parentElement && state.currentEl.parentElement.tagName === 'PICTURE') {
            ui.form.appendChild(el('p', { 'class': 'wn-le-hint is-warning' }, 'Esta imagem está dentro de <picture>: selecione o elemento pai para trocar também as versões <source>.'));
        }

        addField('URL da imagem', textInput(model.getAttribute('src'), function (v) {
            model.setAttribute('src', v.trim());
            model.removeAttribute('srcset');
            model.removeAttribute('sizes');
            var preview = field.querySelector('img');
            if (preview) {
                preview.src = v.trim();
            }
            commitModel(model);
        }, { inputmode: 'url' }));

        var id = attachmentId(model);
        addField('Texto alternativo (alt)', textInput(model.getAttribute('alt'), function (v) {
            model.setAttribute('alt', v);
            state.altChange = id ? { id: id, alt: v } : null;
            commitModel(model);
        }, { placeholder: 'Descreva a imagem para leitores de ecrã e SEO' }),
        id ? 'Também será atualizado na Biblioteca de Média (imagem #' + id + ').' : 'Descreva o que a imagem mostra.');

        addField('Título (tooltip)', textInput(model.getAttribute('title'), function (v) {
            if (v) {
                model.setAttribute('title', v);
            } else {
                model.removeAttribute('title');
            }
            commitModel(model);
        }));
    }

    function renderContainerForm() {
        var root = state.currentEl;
        var found = [];

        if (root && document.contains(root)) {
            var nodes = root.querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, a, button, img, blockquote, figcaption, label');
            for (var i = 0; i < nodes.length && found.length < 14; i++) {
                var node = nodes[i];
                if (!isEditable(node) || kindOf(node) === 'container') {
                    continue;
                }
                // Evita repetir um link que já está dentro de um texto listado.
                if (node.tagName === 'A' && found.some(function (f) { return f.contains(node); })) {
                    continue;
                }
                found.push(node);
            }
        }

        if (!found.length) {
            ui.form.appendChild(el('div', { 'class': 'wn-le-empty' }, 'Este bloco não tem textos, links ou imagens para editar diretamente. Use o separador HTML para alterar a estrutura.'));
            renderManualListChooser();
            return;
        }

        ui.form.appendChild(el('p', { 'class': 'wn-le-hint' }, 'Escolha o que quer editar dentro deste bloco:'));

        var list = el('div', { 'class': 'wn-le-children' });
        found.forEach(function (node) {
            var kind = kindOf(node);
            var row = el('button', { type: 'button', 'class': 'wn-le-child is-' + kind });
            row.appendChild(el('span', { 'class': 'wn-le-child-tag' }, node.tagName.toLowerCase()));

            var text = kind === 'image'
                ? (node.getAttribute('alt') || (node.getAttribute('src') || '').split('/').pop() || 'imagem')
                : (node.textContent || '').replace(/\s+/g, ' ').trim();
            row.appendChild(el('span', { 'class': 'wn-le-child-text' }, text.length > 70 ? text.slice(0, 70) + '…' : text));

            row.addEventListener('mouseenter', function () {
                showOverlay(ui.overlay, node);
                ui.overlay.classList.add('is-visible');
            });
            row.addEventListener('mouseleave', hideHover);
            row.addEventListener('click', function () {
                if (state.dirty && !window.confirm(S.discard || 'Descartar as alterações não salvas?')) {
                    return;
                }
                revertPreview();
                state.dirty = false;
                closePanel(false, true);
                hideHover();
                selectElement(node);
            });
            list.appendChild(row);
        });
        ui.form.appendChild(list);
        ui.form.appendChild(el('p', { 'class': 'wn-le-hint' }, 'Para mudar a estrutura do bloco, use o separador HTML.'));
        renderManualListChooser();
    }

    /* ── Fase 2: dados reais do post ────────────────────────────────── */

    var AUTO_FIELDS = [
        ['title', '.entry-title, .wp-block-post-title, .post-title, .product_title'],
        ['excerpt', '.entry-summary, .wp-block-post-excerpt, .post-excerpt'],
        ['thumbnail', 'img.wp-post-image, .wp-block-post-featured-image img, .post-thumbnail img']
    ];

    /**
     * Descobre a que post (e campo) pertence o elemento:
     *  - explícito: data-wn-post="ID" e data-wn-field="title|excerpt|thumbnail|meta:chave";
     *  - automático: classes post-ID (post_class()) e classes padrão do WP para título,
     *    resumo e imagem destacada.
     */
    function detectBinding(node) {
        var container = node.closest('[data-wn-post]');
        var postId = container ? parseInt(container.getAttribute('data-wn-post'), 10) || 0 : 0;

        if (!postId) {
            for (var n = node; n && n !== document.body && n.nodeType === 1; n = n.parentElement) {
                var m = /(?:^|\s)post-(\d+)(?:\s|$)/.exec(n.getAttribute('class') || '');
                var res = state.resolved.get(n);
                if (m || res) {
                    postId = m ? parseInt(m[1], 10) : res.id;
                    container = n;
                    break;
                }
            }
        }

        var field = '';
        var target = null;
        var explicit = node.closest('[data-wn-field]');

        if (explicit && (!container || container.contains(explicit))) {
            field = explicit.getAttribute('data-wn-field') || '';
            target = explicit;
        } else {
            for (var i = 0; i < AUTO_FIELDS.length && !field; i++) {
                var sel = AUTO_FIELDS[i][1];
                var t = null;
                if (AUTO_FIELDS[i][0] === 'thumbnail') {
                    t = node.matches(sel) ? node : (node.querySelectorAll(sel).length === 1 && node.matches('.post-thumbnail, .wp-block-post-featured-image, figure') ? node.querySelector(sel) : null);
                } else {
                    t = node.closest(sel);
                }
                if (t && (!container || container.contains(t))) {
                    field = AUTO_FIELDS[i][0];
                    target = t;
                }
            }
        }

        // Página individual: o título/resumo pode estar fora do <article>.
        if (!postId && field && CFG.postId) {
            postId = parseInt(CFG.postId, 10) || 0;
        }

        if (!postId) {
            return null;
        }

        return { postId: postId, field: field, target: target, container: container };
    }

    function loadPost(id, fresh) {
        if (!state.postCache[id] || fresh) {
            state.postCache[id] = postAjax({ action: 'wn_le_post_info', post_id: String(id) }).then(function (data) {
                return data.post;
            });
            state.postCache[id].catch(function () {
                delete state.postCache[id];
            });
        }
        return state.postCache[id];
    }

    function setPostChangeState(key, value) {
        state.postChanges[key] = value;
        markDirty(true);
    }

    function currentPostValue(post, key) {
        if (Object.prototype.hasOwnProperty.call(state.postChanges, key)) {
            return state.postChanges[key];
        }
        if (key === 'title' || key === 'excerpt') {
            return post[key];
        }
        if (key === 'thumbnail') {
            return post.thumbnail;
        }
        if (key.indexOf('meta:') === 0) {
            var id = key.slice(5);
            for (var i = 0; i < post.fields.length; i++) {
                if (post.fields[i].id === id) {
                    return post.fields[i].value;
                }
            }
        }
        return '';
    }

    /** Pré-visualiza um texto no elemento ligado ao campo, guardando o original. */
    function previewText(target, value) {
        if (!target || !document.contains(target)) {
            return;
        }
        // Altera só o texto do elemento mais interno (ex.: o <a> dentro do título),
        // sem recriar nós: o elemento selecionado continua a ser o mesmo.
        var host = target;
        while (host.children.length === 1 && host.firstElementChild.tagName !== 'IMG') {
            host = host.firstElementChild;
        }
        if (host.children.length !== 0) {
            return;
        }
        if (!state.postOrig.has(host)) {
            state.postOrig.set(host, { text: host.textContent });
        }
        host.textContent = value;
        syncOverlays();
    }

    function previewImage(target, url) {
        if (!target || target.tagName !== 'IMG' || !document.contains(target)) {
            return;
        }
        if (!state.postOrig.has(target)) {
            state.postOrig.set(target, {
                src: target.getAttribute('src'),
                srcset: target.getAttribute('srcset'),
                sizes: target.getAttribute('sizes')
            });
        }
        if (url) {
            target.setAttribute('src', url);
            target.removeAttribute('srcset');
            target.removeAttribute('sizes');
        }
        syncOverlays();
    }

    function undoPostPreview() {
        state.postOrig.forEach(function (orig, target) {
            if ('text' in orig) {
                target.textContent = orig.text;
                return;
            }
            ['src', 'srcset', 'sizes'].forEach(function (attr) {
                if (orig[attr] === null) {
                    target.removeAttribute(attr);
                } else {
                    target.setAttribute(attr, orig[attr]);
                }
            });
        });
        state.postOrig = new Map();
    }

    function postImageControl(value, onChange) {
        return imageField(value, onChange);
    }

    /** Desenha o controlo de um campo do post dentro de `parent`. */
    function renderPostField(parent, post, key, binding, ctx) {
        var bound = binding && binding.field === key ? binding.target : null;
        var value = ctx ? ctx.get(key) : currentPostValue(post, key);
        var setPostChange = ctx ? ctx.set : setPostChangeState;
        var label;
        var control;
        var type = 'text';

        if (key === 'title') {
            label = 'Título';
        } else if (key === 'excerpt') {
            label = 'Resumo';
            type = 'textarea';
        } else if (key === 'thumbnail') {
            label = 'Imagem destacada';
            type = 'single_image';
        } else {
            var def = null;
            for (var i = 0; i < post.fields.length; i++) {
                if ('meta:' + post.fields[i].id === key) {
                    def = post.fields[i];
                }
            }
            if (!def) {
                return;
            }
            label = def.name;
            type = def.type;
            if (type === 'select') {
                control = el('select', { 'class': 'wn-le-input' });
                control.appendChild(el('option', { value: '' }, '—'));
                Object.keys(def.options || {}).forEach(function (optKey) {
                    var opt = el('option', { value: optKey }, def.options[optKey]);
                    if (String(value) === optKey) {
                        opt.selected = true;
                    }
                    control.appendChild(opt);
                });
                control.addEventListener('change', function () {
                    setPostChange(key, control.value);
                    previewText(bound, control.options[control.selectedIndex].text);
                });
            } else if (type === 'checkbox') {
                var check = el('input', { type: 'checkbox', 'class': 'wn-le-check' });
                check.checked = !!value;
                check.addEventListener('change', function () {
                    setPostChange(key, check.checked ? 1 : 0);
                });
                control = el('label', { 'class': 'wn-le-check-row' });
                control.appendChild(check);
                control.appendChild(document.createTextNode(' Ativo'));
            }
        }

        if (!control) {
            if (type === 'image_advanced') {
                control = galleryControl(value || [], function (list) {
                    setPostChange(key, list.map(function (i) { return i.id; }));
                    if (!ctx) {
                        state.refreshAfterSave = true;
                    }
                });
            } else if (type === 'single_image') {
                control = postImageControl(value, function (att) {
                    setPostChange(key, att ? (key === 'thumbnail' ? att.id : att.id) : 0);
                    if (att) {
                        previewImage(bound, att.url);
                    }
                });
            } else if (type === 'textarea' || type === 'wysiwyg') {
                control = el('textarea', { 'class': 'wn-le-input wn-le-textarea', rows: '4' });
                control.value = value || '';
                control.addEventListener('input', function () {
                    setPostChange(key, control.value);
                    previewText(bound, type === 'wysiwyg' ? control.value.replace(/<[^>]*>/g, '') : control.value);
                });
            } else {
                control = textInput(value, function (v) {
                    setPostChange(key, v);
                    previewText(bound, v);
                }, {
                    type: type === 'number' ? 'number' : (type === 'email' ? 'email' : (type === 'url' ? 'url' : 'text'))
                });
            }
        }

        var wrap = addField(label, control, type === 'wysiwyg' ? 'Aceita HTML simples (negrito, links, listas).' : '', parent);
        if (bound) {
            wrap.classList.add('is-bound');
        }
    }

    function renderPostSection(binding) {
        var focusOnly = !!binding.field;
        var box = el(focusOnly ? 'div' : 'details', { 'class': 'wn-le-post' + (focusOnly ? ' is-focus' : '') });
        if (!focusOnly && binding.container === state.selected) {
            box.setAttribute('open', '');
        }

        var head = el(focusOnly ? 'div' : 'summary', { 'class': 'wn-le-post-head' });
        head.appendChild(el('span', { 'class': 'wn-le-post-badge' }, 'Dados do post'));
        var headTitle = el('span', { 'class': 'wn-le-post-title' }, 'A carregar…');
        head.appendChild(headTitle);
        box.appendChild(head);

        var body = el('div', { 'class': 'wn-le-post-body' });
        box.appendChild(body);
        ui.form.appendChild(box);

        loadPost(binding.postId)
            .then(function (post) {
                if (state.postBinding !== binding || !document.contains(box)) {
                    return;
                }

                headTitle.textContent = post.typeLabel + ' #' + post.id + (post.title ? ' · ' + post.title : '');

                var keys = [];
                if (post.supports.title) {
                    keys.push('title');
                }
                if (post.supports.excerpt) {
                    keys.push('excerpt');
                }
                if (post.supports.thumbnail) {
                    keys.push('thumbnail');
                }
                post.fields.forEach(function (f) {
                    keys.push('meta:' + f.id);
                });

                if (focusOnly) {
                    if (keys.indexOf(binding.field) === -1) {
                        body.appendChild(el('p', { 'class': 'wn-le-hint is-warning' }, 'O campo "' + binding.field + '" não está disponível para este post. Use o separador HTML.'));
                    } else {
                        renderPostField(body, post, binding.field, binding);
                        body.appendChild(el('p', { 'class': 'wn-le-hint' }, 'Grava no próprio post: a alteração aparece em todas as páginas onde este conteúdo é exibido.'));
                    }

                    var others = keys.filter(function (k) {
                        return k !== binding.field;
                    });
                    if (others.length) {
                        var more = el('details', { 'class': 'wn-le-post-more' });
                        more.appendChild(el('summary', null, 'Outros campos deste ' + post.typeLabel.toLowerCase() + ' (' + others.length + ')'));
                        var moreBody = el('div', { 'class': 'wn-le-post-body' });
                        others.forEach(function (k) {
                            renderPostField(moreBody, post, k, binding);
                        });
                        more.appendChild(moreBody);
                        body.appendChild(more);
                    }
                } else {
                    keys.forEach(function (k) {
                        renderPostField(body, post, k, binding);
                    });
                }

                if (post.editLink) {
                    var link = el('a', { href: post.editLink, target: '_blank', rel: 'noopener', 'class': 'wn-le-post-link' }, 'Abrir no painel do WordPress ↗');
                    body.appendChild(link);
                }
            })
            .catch(function (error) {
                headTitle.textContent = 'Indisponível';
                body.appendChild(el('p', { 'class': 'wn-le-hint is-warning' }, error.message));
            });
    }

    function savePostChanges() {
        var binding = state.postBinding;
        var changes = {};
        var meta = {};

        Object.keys(state.postChanges).forEach(function (key) {
            if (key.indexOf('meta:') === 0) {
                meta[key.slice(5)] = state.postChanges[key];
            } else {
                changes[key] = state.postChanges[key];
            }
        });
        if (Object.keys(meta).length) {
            changes.meta = meta;
        }

        return postAjax({
            action: 'wn_le_save_post',
            post_id: String(binding.postId),
            changes: JSON.stringify(changes),
            page_path: CFG.pagePath,
            page_url: CFG.pageUrl
        }).then(function (data) {
            state.postCache[binding.postId] = Promise.resolve(data.post);
            state.postChanges = {};
            // As pré-visualizações passam a ser o estado real da página.
            state.postOrig = new Map();
        });
    }

    /* ── Fase 3: listas de posts e galerias ─────────────────────────── */

    function postIdOf(node) {
        if (!node || node.nodeType !== 1) {
            return 0;
        }
        var explicit = node.getAttribute('data-wn-post');
        if (explicit) {
            return parseInt(explicit, 10) || 0;
        }
        var m = /(?:^|\s)post-(\d+)(?:\s|$)/.exec(node.getAttribute('class') || '');
        if (m) {
            return parseInt(m[1], 10);
        }
        var r = state.resolved.get(node);
        return r ? r.id : 0;
    }

    function postTypeOf(node) {
        var m = /(?:^|\s)type-([a-z0-9_-]+)(?:\s|$)/.exec(node.getAttribute('class') || '');
        if (m) {
            return m[1];
        }
        var r = state.resolved.get(node);
        return r ? r.type : '';
    }

    function listItems(list) {
        return Array.prototype.filter.call(list.children, function (child) {
            return postIdOf(child) > 0;
        });
    }

    /**
     * Lista de posts: data-wn-list="tipo" (explícito) ou, automaticamente, um
     * contentor cujos filhos diretos são posts do mesmo tipo (post_class()).
     * Só é mostrada quando se seleciona a própria lista ou um dos seus itens.
     */
    function detectList(node) {
        var candidates = [node, node.parentElement];
        for (var i = 0; i < candidates.length; i++) {
            var c = candidates[i];
            if (!c || c === document.body || c.nodeType !== 1) {
                continue;
            }
            if (c.hasAttribute('data-wn-list')) {
                return { el: c, type: c.getAttribute('data-wn-list'), explicit: true };
            }
            var items = listItems(c);
            if (!items.length) {
                continue;
            }
            var type = postTypeOf(items[0]);
            var same = type && items.every(function (it) {
                return postTypeOf(it) === type;
            });
            // Um único filho só conta como lista se o item selecionado for esse filho.
            if (same && (items.length > 1 || c !== node)) {
                return { el: c, type: type, explicit: false };
            }
        }
        return null;
    }

    function itemTitle(item) {
        var t = item.querySelector('[data-wn-field="title"], .entry-title, .wp-block-post-title, .post-title, .product_title, h1, h2, h3, h4');
        var text = ((t || item).textContent || '').replace(/\s+/g, ' ').trim();
        return text.length > 60 ? text.slice(0, 60) + '…' : (text || 'Item #' + postIdOf(item));
    }

    function loadType(slug) {
        if (!state.typeCache[slug]) {
            state.typeCache[slug] = postAjax({ action: 'wn_le_type_info', post_type: slug }).then(function (data) {
                return data.type;
            });
            state.typeCache[slug].catch(function () {
                delete state.typeCache[slug];
            });
        }
        return state.typeCache[slug];
    }

    /** Busca a página atual de novo (sem cache) para recarregar só um bloco. */
    function fetchFreshDoc() {
        var url = new URL(window.location.href);
        url.searchParams.set('wn_le_fresh', String(Date.now()));
        return fetch(url.toString(), { credentials: 'same-origin', cache: 'no-store' })
            .then(function (r) {
                if (!r.ok) {
                    throw new Error('HTTP ' + r.status);
                }
                return r.text();
            })
            .then(function (html) {
                return new DOMParser().parseFromString(html, 'text/html');
            });
    }

    function locateList(doc, list, knownIds) {
        if (list.el.id) {
            return doc.getElementById(list.el.id);
        }
        if (list.explicit) {
            var sel = '[data-wn-list="' + (window.CSS && CSS.escape ? CSS.escape(list.type) : list.type) + '"]';
            var index = Array.prototype.indexOf.call(document.querySelectorAll(sel), list.el);
            return doc.querySelectorAll(sel)[index] || null;
        }
        for (var i = 0; i < knownIds.length; i++) {
            var found = doc.querySelector('.post-' + knownIds[i] + ', [data-wn-post="' + knownIds[i] + '"]');
            if (found && found.parentElement) {
                return found.parentElement;
            }
        }
        // Itens sem post_class(): procura pelo mesmo caminho na página.
        var paths = [buildSelector(list.el, true), buildSelector(list.el, false)];
        for (var j = 0; j < paths.length; j++) {
            try {
                var byPath = paths[j] && doc.querySelector(paths[j]);
                if (byPath) {
                    return byPath;
                }
            } catch (e) {
                // seletor inválido: tenta o seguinte
            }
        }
        return null;
    }

    /** Substitui o conteúdo da lista pelo HTML atual do servidor. */
    function refreshList(list, knownIds, expectId) {
        return fetchFreshDoc().then(function (doc) {
            var fresh = locateList(doc, list, knownIds);
            if (!fresh) {
                showToast('Salvo. Recarregue a página para ver a lista atualizada.', 'info', 5000);
                return false;
            }
            list.el.innerHTML = fresh.innerHTML;
            // Os itens foram recriados com a ordem do servidor: uma reordenação
            // por salvar já não se aplica a estes nós.
            if (state.pendingOrder && state.pendingOrder.list.el === list.el) {
                state.pendingOrder = null;
            }
            var after = (list.resolved || list.manual) ? resolveContainer(list.el, true) : Promise.resolve();
            return after.then(function () {
                if (expectId && idsOf(list).indexOf(expectId) === -1) {
                    showToast('Item criado, mas esta lista não o mostra (ordenação, filtro ou paginação).', 'info', 6000);
                }
                return true;
            });
        });
    }

    function idsOf(list) {
        return listItems(list.el).map(postIdOf);
    }

    function cardUrls(child) {
        var links = [];
        if (child.matches('a[href]')) {
            links.push(child);
        }
        Array.prototype.push.apply(links, child.querySelectorAll('h1 a[href], h2 a[href], h3 a[href], h4 a[href]'));
        Array.prototype.push.apply(links, child.querySelectorAll('a[href]'));

        var urls = [];
        for (var i = 0; i < links.length && urls.length < 4; i++) {
            try {
                var u = new URL(links[i].href, window.location.href);
                if (u.origin !== window.location.origin) {
                    continue;
                }
                u.hash = '';
                if (urls.indexOf(u.toString()) === -1) {
                    urls.push(u.toString());
                }
            } catch (e) {
                // link inválido
            }
        }
        return urls;
    }

    /**
     * Identifica os itens de um contentor pelos links dos cartões (o servidor
     * converte os URLs nos posts). Devolve uma lista se pelo menos dois filhos
     * forem posts do mesmo tipo.
     */
    function resolveContainer(container, force) {
        if (!force && state.resolvedLists.has(container)) {
            return state.resolvedLists.get(container);
        }

        var children = Array.prototype.slice.call(container.children).filter(function (c) {
            return !isOwnUI(c) && ['SCRIPT', 'STYLE', 'TEMPLATE'].indexOf(c.tagName) === -1;
        });
        var perChild = children.map(cardUrls);
        var all = [];
        perChild.forEach(function (list) {
            list.forEach(function (u) {
                if (all.indexOf(u) === -1) {
                    all.push(u);
                }
            });
        });

        var promise;
        if (children.length < 1 || !all.length) {
            promise = Promise.resolve(null);
        } else {
            promise = postAjax({ action: 'wn_le_resolve_urls', urls: JSON.stringify(all.slice(0, 100)) })
                .then(function (data) {
                    var map = data.map || {};
                    var counts = {};
                    children.forEach(function (child, i) {
                        for (var k = 0; k < perChild[i].length; k++) {
                            var hit = map[perChild[i][k]];
                            if (hit) {
                                state.resolved.set(child, hit);
                                counts[hit.type] = (counts[hit.type] || 0) + 1;
                                return;
                            }
                        }
                    });
                    var best = '';
                    Object.keys(counts).forEach(function (t) {
                        if (!best || counts[t] > counts[best]) {
                            best = t;
                        }
                    });
                    return best && counts[best] >= 2 ? { el: container, type: best, explicit: false, resolved: true } : null;
                })
                .catch(function () {
                    return null;
                });
        }

        state.resolvedLists.set(container, promise);
        return promise;
    }

    /** Depois de selecionar, tenta reconhecer a lista pelos links (assíncrono). */
    function tryResolveList(node) {
        var candidates = [node, node.parentElement].filter(function (c) {
            return c && c !== document.body && c !== document.documentElement && c.children.length >= 2;
        });

        (function next(i) {
            if (i >= candidates.length || state.selected !== node) {
                return;
            }
            resolveContainer(candidates[i]).then(function (list) {
                if (state.selected !== node || state.list) {
                    return;
                }
                if (!list) {
                    next(i + 1);
                    return;
                }
                state.list = list;
                if (!state.postBinding) {
                    state.postBinding = detectBinding(node);
                }
                if (state.panelOpen && state.tab === 'content' && !state.dirty) {
                    renderForm();
                }
            });
        })(0);
    }

    /** Escolha manual: "este bloco é uma lista de…" (para temas sem marcação). */
    function renderManualListChooser() {
        var types = CFG.postTypes || [];
        if (!types.length || state.list) {
            return;
        }

        var box = el('details', { 'class': 'wn-le-post-more wn-le-manual-list' });
        box.appendChild(el('summary', null, 'Este bloco é uma lista de conteúdos?'));
        var body = el('div', { 'class': 'wn-le-post-body' });

        var select = el('select', { 'class': 'wn-le-input' });
        select.appendChild(el('option', { value: '' }, '— escolher tipo —'));
        types.forEach(function (t) {
            select.appendChild(el('option', { value: t.slug }, t.label));
        });
        var go = el('button', { type: 'button', 'class': 'wn-le-btn wn-le-btn-primary' }, 'Gerir como lista');
        go.disabled = true;
        select.addEventListener('change', function () {
            go.disabled = !select.value;
        });
        go.addEventListener('click', function () {
            var container = state.selected;
            state.list = { el: container, type: select.value, explicit: false, manual: true };
            resolveContainer(container, true).then(function () {
                renderForm();
            });
        });

        addField('Tipo de conteúdo', select, 'Permite adicionar itens a este bloco. Para o reconhecimento automático, use data-wn-list no template.', body);
        body.appendChild(go);
        box.appendChild(body);
        ui.form.appendChild(box);
    }

    function renderListSection(list) {
        var box = el('div', { 'class': 'wn-le-list' });
        var head = el('div', { 'class': 'wn-le-post-head' });
        head.appendChild(el('span', { 'class': 'wn-le-post-badge is-list' }, 'Lista'));
        var headTitle = el('span', { 'class': 'wn-le-post-title' }, list.type);
        head.appendChild(headTitle);
        box.appendChild(head);

        var body = el('div', { 'class': 'wn-le-post-body' });
        box.appendChild(body);
        ui.form.appendChild(box);

        var rows = el('div', { 'class': 'wn-le-children wn-le-list-rows' });
        body.appendChild(rows);

        function paintRows() {
            rows.innerHTML = '';
            var items = listItems(list.el);
            headTitle.textContent = (state.listType ? state.listType.labelPlural : list.type) + ' (' + items.length + ')';
            if (!items.length) {
                rows.appendChild(el('div', { 'class': 'wn-le-empty' }, list.manual
                    ? 'Não foi possível identificar os itens existentes (os cartões não têm link para o post). Pode adicionar novos itens.'
                    : 'A lista está vazia.'));
            }
            items.forEach(function (item, index) {
                var row = el('div', { 'class': 'wn-le-list-row' });
                var name = el('button', { type: 'button', 'class': 'wn-le-list-name', title: 'Editar este item' }, itemTitle(item));
                name.addEventListener('mouseenter', function () {
                    showOverlay(ui.overlay, item);
                    ui.overlay.classList.add('is-visible');
                });
                name.addEventListener('mouseleave', hideHover);
                name.addEventListener('click', function () {
                    if (state.dirty && !window.confirm(S.discard || 'Descartar as alterações não salvas?')) {
                        return;
                    }
                    revertPreview();
                    state.dirty = false;
                    closePanel(false, true);
                    hideHover();
                    selectElement(item);
                });
                row.appendChild(name);

                var up = el('button', { type: 'button', 'class': 'wn-le-mini', title: 'Subir', 'aria-label': 'Subir' }, '↑');
                var down = el('button', { type: 'button', 'class': 'wn-le-mini', title: 'Descer', 'aria-label': 'Descer' }, '↓');
                var trash = el('button', { type: 'button', 'class': 'wn-le-mini is-danger', title: 'Mover para a lixeira', 'aria-label': 'Mover para a lixeira' }, '✕');
                up.disabled = index === 0;
                down.disabled = index === items.length - 1;

                up.addEventListener('click', function () {
                    moveItem(list, item, -1);
                    paintRows();
                });
                down.addEventListener('click', function () {
                    moveItem(list, item, 1);
                    paintRows();
                });
                trash.addEventListener('click', function () {
                    trashItem(list, item, paintRows);
                });

                row.appendChild(up);
                row.appendChild(down);
                row.appendChild(trash);
                rows.appendChild(row);
            });
        }

        paintRows();

        body.appendChild(el('p', { 'class': 'wn-le-hint' }, 'A ordem é guardada no campo "Ordem" (menu_order) e só tem efeito se a listagem estiver ordenada por ele.'));

        var addBtn = el('button', { type: 'button', 'class': 'wn-le-btn wn-le-btn-primary wn-le-add' }, '+ Adicionar novo');
        var formBox = el('div', { 'class': 'wn-le-create', hidden: '' });
        body.appendChild(addBtn);
        body.appendChild(formBox);

        loadType(list.type)
            .then(function (type) {
                state.listType = type;
                addBtn.textContent = '+ Adicionar ' + type.label.toLowerCase();
                paintRows();
            })
            .catch(function (error) {
                addBtn.hidden = true;
                body.appendChild(el('p', { 'class': 'wn-le-hint is-warning' }, error.message));
            });

        addBtn.addEventListener('click', function () {
            if (!state.listType) {
                return;
            }
            addBtn.hidden = true;
            formBox.hidden = false;
            renderCreateForm(list, state.listType, formBox, function () {
                addBtn.hidden = false;
                formBox.hidden = true;
                formBox.innerHTML = '';
                paintRows();
            });
        });
    }

    function moveItem(list, item, dir) {
        if (!state.pendingOrder) {
            state.pendingOrder = { list: list, original: listItems(list.el) };
        }
        var items = listItems(list.el);
        var index = items.indexOf(item);
        var other = items[index + dir];
        if (!other) {
            return;
        }
        if (dir < 0) {
            list.el.insertBefore(item, other);
        } else {
            list.el.insertBefore(other, item);
        }
        markDirty(true);
        syncOverlays();
    }

    function undoOrder() {
        if (!state.pendingOrder) {
            return;
        }
        var order = state.pendingOrder;
        order.original.forEach(function (item) {
            order.list.el.appendChild(item);
        });
        state.pendingOrder = null;
    }

    function saveOrder() {
        var order = state.pendingOrder;
        return postAjax({
            action: 'wn_le_reorder',
            ids: idsOf(order.list).join(','),
            page_path: CFG.pagePath,
            page_url: CFG.pageUrl
        }).then(function () {
            state.pendingOrder = null;
        });
    }

    function trashItem(list, item, done) {
        var title = itemTitle(item);
        if (!window.confirm('Mover "' + title + '" para a lixeira?\nPode restaurá-lo depois em Posts › Lixeira.')) {
            return;
        }
        var id = postIdOf(item);
        postAjax({ action: 'wn_le_trash_post', post_id: String(id), page_path: CFG.pagePath, page_url: CFG.pageUrl })
            .then(function () {
                if (state.pendingOrder) {
                    state.pendingOrder.original = state.pendingOrder.original.filter(function (it) {
                        return it !== item;
                    });
                }
                item.classList.add('wn-le-leaving');
                window.setTimeout(function () {
                    if (item.parentNode) {
                        item.parentNode.removeChild(item);
                    }
                    delete state.postCache[id];
                    done();
                }, 260);
                showToast('"' + title + '" foi movido para a lixeira.', 'success');
            })
            .catch(function (error) {
                showToast(error.message, 'error', 6000);
            });
    }

    function renderCreateForm(list, type, box, close) {
        box.innerHTML = '';
        var values = {};
        var ctx = {
            get: function (key) {
                return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : '';
            },
            set: function (key, value) {
                values[key] = value;
            }
        };
        var pseudo = { supports: type.supports, fields: type.fields, title: '', excerpt: '', thumbnail: null };

        box.appendChild(el('div', { 'class': 'wn-le-create-title' }, 'Novo ' + type.label.toLowerCase()));

        var keys = [];
        if (type.supports.title) {
            keys.push('title');
        }
        if (type.supports.excerpt) {
            keys.push('excerpt');
        }
        if (type.supports.thumbnail) {
            keys.push('thumbnail');
        }
        type.fields.forEach(function (f) {
            keys.push('meta:' + f.id);
        });
        keys.forEach(function (k) {
            renderPostField(box, pseudo, k, null, ctx);
        });

        var status = el('select', { 'class': 'wn-le-input' });
        if (type.canPublish) {
            status.appendChild(el('option', { value: 'publish' }, 'Publicado'));
        }
        status.appendChild(el('option', { value: 'draft' }, 'Rascunho'));
        addField('Estado', status, type.canPublish ? '' : 'Será criado como rascunho para revisão.', box);

        var actions = el('div', { 'class': 'wn-le-create-actions' });
        var cancel = el('button', { type: 'button', 'class': 'wn-le-btn' }, 'Cancelar');
        var create = el('button', { type: 'button', 'class': 'wn-le-btn wn-le-btn-primary' }, 'Criar');
        actions.appendChild(cancel);
        actions.appendChild(create);
        box.appendChild(actions);

        var first = box.querySelector('input, textarea');
        if (first) {
            first.focus();
        }

        cancel.addEventListener('click', close);
        create.addEventListener('click', function () {
            var changes = {};
            var meta = {};
            Object.keys(values).forEach(function (key) {
                if (key.indexOf('meta:') === 0) {
                    meta[key.slice(5)] = values[key];
                } else {
                    changes[key] = values[key];
                }
            });
            if (Object.keys(meta).length) {
                changes.meta = meta;
            }

            var known = idsOf(list);
            create.disabled = true;
            create.textContent = 'A criar…';

            postAjax({
                action: 'wn_le_create_post',
                post_type: type.slug,
                status: status.value,
                changes: JSON.stringify(changes),
                page_path: CFG.pagePath,
                page_url: CFG.pageUrl
            })
                .then(function (data) {
                    if (data.warning) {
                        showToast(data.warning, 'warning', 6000);
                    }
                    showToast(type.label + ' criado' + (data.post.status === 'publish' ? '.' : ' como rascunho.'), 'success');
                    if (data.post.status !== 'publish') {
                        close();
                        return;
                    }
                    return refreshList(list, known, data.post.id).then(close);
                })
                .catch(function (error) {
                    create.disabled = false;
                    create.textContent = 'Criar';
                    showToast(error.message, 'error', 6000);
                });
        });
    }

    function pickImages(multiple, callback) {
        if (!(CFG.canMedia && window.wp && window.wp.media)) {
            return;
        }
        var frame = window.wp.media({
            title: multiple ? 'Adicionar imagens' : 'Escolher imagem',
            library: { type: 'image' },
            button: { text: multiple ? 'Adicionar' : 'Usar esta imagem' },
            multiple: multiple ? 'add' : false
        });
        frame.on('select', function () {
            var list = frame.state().get('selection').toJSON().map(function (att) {
                var size = (att.sizes && (att.sizes.large || att.sizes.full)) || null;
                return { id: att.id, url: size ? size.url : att.url, alt: att.alt || '', width: size ? size.width : att.width, height: size ? size.height : att.height, full: att.url };
            });
            callback(list);
        });
        frame.open();
    }

    /** Controlo de galeria (lista de imagens) com adicionar, remover e reordenar. */
    function galleryControl(initial, onChange) {
        var items = (initial || []).slice();
        var wrap = el('div', { 'class': 'wn-le-gallery' });
        var grid = el('div', { 'class': 'wn-le-gallery-grid' });
        var add = dropzone(true, function (list) {
            items = items.concat(list);
            paint();
            onChange(items);
        }, true);

        function paint() {
            grid.innerHTML = '';
            if (!items.length) {
                grid.appendChild(el('div', { 'class': 'wn-le-img-empty' }, 'Sem imagens'));
            }
            items.forEach(function (item, index) {
                var cell = el('div', { 'class': 'wn-le-gallery-cell' });
                var img = document.createElement('img');
                img.alt = item.alt || '';
                img.src = item.url || '';
                cell.appendChild(img);

                var tools = el('div', { 'class': 'wn-le-gallery-tools' });
                [['←', -1, 'Mover para trás'], ['→', 1, 'Mover para a frente'], ['✕', 0, 'Remover']].forEach(function (t) {
                    var b = el('button', { type: 'button', 'class': 'wn-le-mini' + (t[1] === 0 ? ' is-danger' : ''), title: t[2], 'aria-label': t[2] }, t[0]);
                    if ((t[1] === -1 && index === 0) || (t[1] === 1 && index === items.length - 1)) {
                        b.disabled = true;
                    }
                    b.addEventListener('click', function () {
                        if (t[1] === 0) {
                            items.splice(index, 1);
                        } else {
                            var moved = items.splice(index, 1)[0];
                            items.splice(index + t[1], 0, moved);
                        }
                        paint();
                        onChange(items);
                    });
                    tools.appendChild(b);
                });
                cell.appendChild(tools);
                grid.appendChild(cell);
            });
        }

        wrap.appendChild(grid);
        if (hasMediaLibrary() || canUpload()) {
            wrap.appendChild(add);
        }
        paint();
        return wrap;
    }

    function isGallery(node) {
        return node.matches('.wp-block-gallery, .gallery, [data-wn-gallery]');
    }

    function galleryChildren(model) {
        return Array.prototype.filter.call(model.children, function (c) {
            return c.tagName === 'IMG' || !!c.querySelector('img');
        });
    }

    /** Galeria em HTML (bloco do WordPress ou [gallery]): editada como patch desta página. */
    function renderGalleryForm(model) {
        var children = galleryChildren(model);
        var items = children.map(function (child) {
            var img = child.tagName === 'IMG' ? child : child.querySelector('img');
            return { node: child, url: img.getAttribute('src'), alt: img.getAttribute('alt') || '' };
        });

        addField('Imagens da galeria', galleryControl(items, function (list) {
            var template = children[children.length - 1] || null;
            galleryChildren(model).forEach(function (c) {
                c.parentNode.removeChild(c);
            });
            var anchor = null;
            for (var i = 0; i < model.childNodes.length; i++) {
                var n = model.childNodes[i];
                if (n.nodeType === 1 && n.tagName === 'FIGCAPTION') {
                    anchor = n;
                }
            }
            list.forEach(function (item) {
                var node = item.node ? item.node : buildGalleryItem(template, item);
                model.insertBefore(node, anchor);
            });
            commitModel(model);
        }), 'Guardado como HTML desta página. Para galerias de campos Meta Box use o campo do post.');
    }

    function buildGalleryItem(template, att) {
        var node;
        if (template) {
            node = template.cloneNode(true);
        } else {
            node = el('figure', { 'class': 'wp-block-image size-large' });
            node.appendChild(document.createElement('img'));
        }
        var img = node.tagName === 'IMG' ? node : node.querySelector('img');
        img.setAttribute('src', att.url);
        img.setAttribute('alt', att.alt || '');
        img.removeAttribute('srcset');
        img.removeAttribute('sizes');
        if (att.width && att.height) {
            img.setAttribute('width', String(att.width));
            img.setAttribute('height', String(att.height));
        }
        if (att.id) {
            img.setAttribute('data-id', String(att.id));
            var cls = (img.getAttribute('class') || '').replace(/(?:^|\s)wp-image-\d+(?=\s|$)/g, '').trim();
            img.setAttribute('class', (cls ? cls + ' ' : '') + 'wp-image-' + att.id);
        }
        var link = node.querySelector('a[href]');
        if (link) {
            link.setAttribute('href', att.full || att.url);
        }
        var caption = node.querySelector('figcaption');
        if (caption) {
            caption.parentNode.removeChild(caption);
        }
        return node;
    }

    /** Depois de gravar um campo de galeria, recarrega o elemento ligado. */
    function refreshBound(binding) {
        if (!binding || !binding.target || !binding.field) {
            return Promise.resolve();
        }
        return fetchFreshDoc().then(function (doc) {
            var scope = doc.querySelector('[data-wn-post="' + binding.postId + '"], .post-' + binding.postId) || doc;
            var fresh = scope.querySelector('[data-wn-field="' + binding.field + '"]');
            if (fresh && document.contains(binding.target)) {
                binding.target.innerHTML = fresh.innerHTML;
                syncOverlays();
            } else {
                showToast('Salvo. Recarregue a página para ver a galeria atualizada.', 'info', 5000);
            }
        });
    }

    function saveAlt(change) {
        var body = new URLSearchParams();
        body.set('action', 'wn_le_set_alt');
        body.set('nonce', CFG.nonce);
        body.set('id', String(change.id));
        body.set('alt', change.alt);

        return fetch(CFG.ajaxUrl, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
            body: body.toString()
        })
            .then(function (r) {
                return r.json().catch(function () {
                    return null;
                });
            })
            .then(function (json) {
                if (!json || !json.success) {
                    showToast('O alt foi salvo nesta página, mas não na Biblioteca de Média.', 'warning', 5000);
                }
            })
            .catch(function () {
                showToast('O alt foi salvo nesta página, mas não na Biblioteca de Média.', 'warning', 5000);
            });
    }

    /* ── Pré-visualização ───────────────────────────────────────────── */

    function onCodeInput() {
        if (!state.panelOpen) {
            return;
        }
        markDirty(true);
        state.revertArmed = 0;
        ui.revert.classList.remove('is-armed');
        ui.revert.textContent = S.revert || 'Reverter edição';

        if (state.previewTimer) {
            window.clearTimeout(state.previewTimer);
        }
        state.previewTimer = window.setTimeout(applyPreview, 180);
    }

    function detachCurrent() {
        for (var i = 0; i < state.currentNodes.length; i++) {
            var node = state.currentNodes[i];
            if (node && node.parentNode) {
                node.parentNode.removeChild(node);
            }
        }
    }

    function insertNodes(nodes) {
        if (!state.parent) {
            return;
        }

        for (var i = 0; i < nodes.length; i++) {
            if (state.anchor && state.anchor.parentNode === state.parent) {
                state.parent.insertBefore(nodes[i], state.anchor);
            } else {
                state.parent.appendChild(nodes[i]);
            }
        }
    }

    function applyPreview() {
        if (!state.panelOpen || !state.parent) {
            return;
        }

        var frag = parseFragment(ui.code.value);
        var nodes = Array.prototype.slice.call(frag.childNodes);

        detachCurrent();
        insertNodes(nodes);

        state.currentNodes = nodes;
        state.currentEl = firstElement(nodes);

        if (state.currentEl) {
            showOverlay(ui.selected, state.currentEl);
            ui.selected.classList.add('is-visible');
        } else {
            hideSelected();
        }
    }

    function revertPreview() {
        if (state.previewTimer) {
            window.clearTimeout(state.previewTimer);
            state.previewTimer = 0;
        }

        undoPostPreview();
        undoOrder();
        state.postChanges = {};
        clearStylePreview();
        if (state.style) {
            state.style.changes = {};
        }

        detachCurrent();

        if (state.baselineNodes.length) {
            insertNodes(state.baselineNodes);
            state.currentNodes = state.baselineNodes.slice();
            state.currentEl = firstElement(state.currentNodes);
        } else {
            state.currentNodes = [];
            state.currentEl = null;
        }

        if (state.currentEl) {
            showOverlay(ui.selected, state.currentEl);
            ui.selected.classList.add('is-visible');
        } else {
            hideSelected();
        }
    }

    /* ── Salvar / reverter ──────────────────────────────────────────── */

    function postAjax(params) {
        var body = new URLSearchParams();
        body.set('nonce', CFG.nonce);
        Object.keys(params).forEach(function (key) {
            body.set(key, params[key]);
        });

        return fetch(CFG.ajaxUrl, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
            body: body.toString()
        })
            .then(function (response) {
                return response.json().catch(function () {
                    return null;
                });
            })
            .then(function (json) {
                if (!json || !json.success) {
                    throw new Error(json && json.data && json.data.message ? json.data.message : 'Não foi possível salvar.');
                }
                return json.data;
            });
    }

    function save() {
        if (!state.panelOpen || state.saving || !state.dirty) {
            return;
        }

        var needPatch = !!state.selector && (ui.code.value !== state.originalHTML || (!!CFG.template && state.scope !== state.scopeOrig));
        var needPost = !!state.postBinding && Object.keys(state.postChanges).length > 0;
        var needOrder = !!state.pendingOrder;
        var needCss = styleDirty();

        if (!needPatch && !needPost && !needOrder && !needCss) {
            markDirty(false);
            return;
        }

        state.saving = true;
        markDirty(true);

        var chain = Promise.resolve();
        if (needPost) {
            chain = chain.then(savePostChanges).then(function () {
                if (state.refreshAfterSave) {
                    state.refreshAfterSave = false;
                    return refreshBound(state.postBinding);
                }
            });
        }
        if (needOrder) {
            chain = chain.then(saveOrder);
        }
        if (needCss) {
            chain = chain.then(saveCss);
        }
        if (needPatch) {
            chain = chain.then(savePatch);
        }

        chain
            .then(function () {
                state.saving = false;
                state.dirty = false;
                if (state.style) {
                    state.style.changes = {};
                    state.style.origEl = null;
                }
                markDirty(false);
                if (needCss && !needPost && !needPatch && !needOrder) {
                    showToast('Estilos gravados no CSS adicional do tema.', 'success');
                    return;
                }
                showToast(needOrder && !needPost && !needPatch ? 'Nova ordem salva.' : (needPost && !needPatch ? 'Conteúdo do post atualizado.' : (S.saved || 'Alterações salvas.')), 'success');
            })
            .catch(function (error) {
                state.saving = false;
                markDirty(true);
                showToast(error && error.message ? error.message : 'Não foi possível salvar a edição.', 'error', 6000);
            });
    }

    function savePatch() {
        return postAjax({
            action: 'wn_le_save',
            page_path: CFG.pagePath,
            page_url: CFG.pageUrl,
            selector: state.selector,
            tag: state.currentEl ? state.currentEl.tagName.toLowerCase() : '',
            html: ui.code.value,
            original_hash: state.originalHash,
            scope: CFG.template ? state.scope : 'page'
        }).then(function (data) {
            var patch = data.patch;
            patch.scope = patch.scope || 'page';
            var previousId = state.currentPatch ? state.currentPatch.id : null;

            if (state.currentPatch && (state.currentPatch.scope || 'page') !== patch.scope) {
                // Página → modelo: o servidor apagou a edição da página.
                // Modelo → página: a edição do modelo continua; esta sobrepõe-se.
                if (patch.scope === 'type') {
                    var gone = findPatchById(previousId);
                    if (gone) {
                        CFG.patches.splice(CFG.patches.indexOf(gone), 1);
                    }
                }
                previousId = null;
            }
            state.scopeOrig = patch.scope;

            state.currentPatch = patch;

            // O que está no DOM passa a ser a nova base para novos cancelamentos.
            state.baselineNodes = state.currentNodes.slice();
            state.originalHTML = ui.code.value;

            if (previousId !== null) {
                var oldPatch = findPatchById(previousId);
                if (oldPatch) {
                    oldPatch.selector = patch.selector;
                    oldPatch.tag = patch.tag;
                    oldPatch.html = patch.html;
                    oldPatch.original_hash = patch.original_hash;
                    oldPatch.updated_at = patch.updated_at;
                    patch = oldPatch;
                }
            }

            if (!findPatchById(patch.id)) {
                CFG.patches.push(patch);
            }

            if (state.altChange) {
                saveAlt(state.altChange);
                state.altChange = null;
            }

            ui.revert.hidden = false;
            renderPatchCount();
            renderSaveScope();
        });
    }

    function revertPatch() {
        if (!state.currentPatch || state.saving) {
            return;
        }

        if (!state.revertArmed) {
            state.revertArmed = 1;
            ui.revert.textContent = 'Confirmar reversão?';
            ui.revert.classList.add('is-armed');
            window.setTimeout(function () {
                state.revertArmed = 0;
                ui.revert.textContent = S.revert || 'Reverter edição';
                ui.revert.classList.remove('is-armed');
            }, 3000);
            return;
        }

        state.revertArmed = 0;
        state.saving = true;
        ui.revert.disabled = true;
        ui.revert.textContent = 'Revertendo...';

        var body = new URLSearchParams();
        body.set('action', 'wn_le_delete');
        body.set('nonce', CFG.nonce);
        body.set('id', String(state.currentPatch.id));

        fetch(CFG.ajaxUrl, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
            body: body.toString()
        })
            .then(function (response) {
                return response.json().catch(function () {
                    return null;
                });
            })
            .then(function (json) {
                if (!json || !json.success) {
                    var message = json && json.data && json.data.message ? json.data.message : 'Não foi possível reverter a edição.';
                    throw new Error(message);
                }

                showToast(S.reverted || 'Edição revertida.', 'success');
                window.setTimeout(function () {
                    window.location.reload();
                }, 350);
            })
            .catch(function (error) {
                state.saving = false;
                ui.revert.disabled = false;
                ui.revert.textContent = S.revert || 'Reverter edição';
                showToast(error && error.message ? error.message : 'Não foi possível reverter a edição.', 'error', 6000);
            });
    }

    /* ── Toasts ─────────────────────────────────────────────────────── */

    function showToast(message, type, duration) {
        if (!ui.toasts) {
            return;
        }

        var toast = document.createElement('div');
        toast.className = 'wn-le-toast is-' + (type || 'info');
        toast.innerHTML = '<span class="wn-le-toast-dot"></span><span></span>';
        toast.lastChild.textContent = message;
        ui.toasts.appendChild(toast);

        while (ui.toasts.children.length > 3) {
            ui.toasts.removeChild(ui.toasts.firstChild);
        }

        window.requestAnimationFrame(function () {
            toast.classList.add('is-in');
        });

        window.setTimeout(function () {
            toast.classList.remove('is-in');
            window.setTimeout(function () {
                if (toast.parentNode) {
                    toast.parentNode.removeChild(toast);
                }
            }, 240);
        }, duration || 3200);
    }

    /* ── Teclado ────────────────────────────────────────────────────── */

    function onKeyDown(event) {
        if (event.target && event.target.closest && event.target.closest('.media-modal')) {
            return;
        }
        // Escape dentro do Monaco fecha primeiro as sugestões/pesquisa do próprio editor.
        if (event.key === 'Escape' && state.monaco && ui.monacoHost.querySelector('.suggest-widget.visible, .find-widget.visible, .parameter-hints-widget.visible')) {
            return;
        }
        if (event.key === 'Escape') {
            if (state.panelOpen) {
                if (state.dirty && !window.confirm(S.discard || 'Descartar as alterações não salvas?')) {
                    return;
                }
                closePanel(true, false);
                event.preventDefault();
                return;
            }
            if (state.active) {
                exitMode();
                event.preventDefault();
            }
            return;
        }

        if (event.altKey && !event.ctrlKey && !event.metaKey && (event.code === 'KeyE' || event.key === 'e' || event.key === 'E')) {
            event.preventDefault();
            toggleMode();
            return;
        }

        if ((event.ctrlKey || event.metaKey) && (event.key === 's' || event.key === 'S')) {
            if (state.panelOpen) {
                event.preventDefault();
                save();
            }
        }
    }

    function onCodeKeyDown(event) {
        if (event.key === 'Tab') {
            event.preventDefault();

            var start = ui.code.selectionStart;
            var end = ui.code.selectionEnd;
            var value = ui.code.value;
            var indent = '  ';

            if (event.shiftKey) {
                var lineStart = value.lastIndexOf('\n', start - 1) + 1;
                if (value.substr(lineStart, 2) === indent) {
                    ui.code.value = value.slice(0, lineStart) + value.slice(lineStart + 2);
                    ui.code.selectionStart = ui.code.selectionEnd = Math.max(lineStart, start - 2);
                    onCodeInput();
                }
                return;
            }

            ui.code.value = value.slice(0, start) + indent + value.slice(end);
            ui.code.selectionStart = ui.code.selectionEnd = start + indent.length;
            onCodeInput();
        }
    }

    /* ── Largura do painel (alça de redimensionar) ─────────────────── */

    var PANEL_DEFAULT_W = 430;
    var PANEL_MIN_W = 360;
    var PANEL_KEY = 'wnLePanelWidth';

    function panelMaxWidth() {
        return Math.max(PANEL_MIN_W, Math.min(1200, window.innerWidth - 80));
    }

    function setPanelWidth(width, persist) {
        var w = Math.round(Math.max(PANEL_MIN_W, Math.min(panelMaxWidth(), width)));
        ui.root.style.setProperty('--wn-le-panel-w', w + 'px');
        ui.resize.setAttribute('aria-valuenow', String(w));
        if (persist) {
            try {
                window.localStorage.setItem(PANEL_KEY, String(w));
            } catch (e) {
                // armazenamento indisponível: a largura vale só nesta visita
            }
        }
        if (state.monaco) {
            state.monaco.layout();
        }
        syncOverlays();
        return w;
    }

    function restorePanelWidth() {
        var saved = 0;
        try {
            saved = parseInt(window.localStorage.getItem(PANEL_KEY) || '', 10) || 0;
        } catch (e) {
            saved = 0;
        }
        if (saved) {
            setPanelWidth(saved, false);
        }
    }

    function bindResize() {
        var dragging = false;

        ui.resize.addEventListener('pointerdown', function (event) {
            if (event.button !== 0) {
                return;
            }
            event.preventDefault();
            dragging = true;
            ui.resize.setPointerCapture(event.pointerId);
            ui.root.classList.add('is-resizing');
            document.documentElement.classList.add('wn-le-resizing');
        });

        ui.resize.addEventListener('pointermove', function (event) {
            if (!dragging) {
                return;
            }
            var right = ui.panel.getBoundingClientRect().right;
            setPanelWidth(right - event.clientX, false);
        });

        function stop(event) {
            if (!dragging) {
                return;
            }
            dragging = false;
            try {
                ui.resize.releasePointerCapture(event.pointerId);
            } catch (e) {
                // já libertado
            }
            ui.root.classList.remove('is-resizing');
            document.documentElement.classList.remove('wn-le-resizing');
            setPanelWidth(ui.panel.getBoundingClientRect().width, true);
        }

        ui.resize.addEventListener('pointerup', stop);
        ui.resize.addEventListener('pointercancel', stop);

        ui.resize.addEventListener('dblclick', function () {
            setPanelWidth(PANEL_DEFAULT_W, true);
        });

        ui.resize.addEventListener('keydown', function (event) {
            var step = event.shiftKey ? 80 : 24;
            var current = ui.panel.getBoundingClientRect().width;
            if (event.key === 'ArrowLeft') {
                event.preventDefault();
                setPanelWidth(current + step, true);
            } else if (event.key === 'ArrowRight') {
                event.preventDefault();
                setPanelWidth(current - step, true);
            } else if (event.key === 'Home') {
                event.preventDefault();
                setPanelWidth(PANEL_DEFAULT_W, true);
            }
        });

        ui.resize.setAttribute('aria-valuemin', String(PANEL_MIN_W));
        ui.resize.setAttribute('aria-valuemax', String(panelMaxWidth()));
        restorePanelWidth();
    }

    /* ── Eventos ────────────────────────────────────────────────────── */

    function bind() {
        ui.toggle.addEventListener('click', toggleMode);
        ui.exit.addEventListener('click', exitMode);
        ui.close.addEventListener('click', function () {
            if (state.dirty && !window.confirm(S.discard || 'Descartar as alterações não salvas?')) {
                return;
            }
            closePanel(true, false);
        });
        ui.cancel.addEventListener('click', function () {
            closePanel(true, false);
        });
        ui.save.addEventListener('click', save);
        ui.revert.addEventListener('click', revertPatch);
        ui.code.addEventListener('input', onCodeInput);
        ui.code.addEventListener('keydown', onCodeKeyDown);
        ui.crumb.addEventListener('scroll', updateCrumbFade, { passive: true });
        ui.format.addEventListener('click', formatCode);
        // Um ficheiro largado fora da dropzone (mas sobre o painel) não deve abrir no browser.
        ui.panel.addEventListener('dragover', function (e) {
            e.preventDefault();
        });
        ui.panel.addEventListener('drop', function (e) {
            e.preventDefault();
        });
        bindResize();
        ui.crumb.addEventListener('wheel', onCrumbWheel, { passive: false });
        for (var t = 0; t < ui.tabs.length; t++) {
            ui.tabs[t].addEventListener('click', function () {
                setTab(this.getAttribute('data-tab'));
            });
        }

        document.addEventListener('pointermove', onPointerMove, true);
        document.addEventListener('click', onClickCapture, true);
        document.addEventListener('auxclick', onAuxClickCapture, true);
        document.addEventListener('submit', onSubmitCapture, true);
        document.addEventListener('keydown', onKeyDown, true);
        document.documentElement.addEventListener('mouseleave', hideHover);

        window.addEventListener('scroll', syncOverlays, true);
        window.addEventListener('resize', syncOverlays);

        window.addEventListener('beforeunload', function (event) {
            if (state.dirty) {
                event.preventDefault();
                event.returnValue = '';
            }
        });
    }

    /* ── Início ─────────────────────────────────────────────────────── */

    ready(function () {
        buildUI();
        bind();
        renderPatchCount();
    });
})();
