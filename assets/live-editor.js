/**
 * WP Lite UI — Live Editor
 *
 * Três tarefas, sem painel lateral:
 *  1. Textos: clicar e escrever no próprio sítio; grava ao sair do texto.
 *  2. Itens de CPT e categorias: clicar nos textos de um cartão abre a janela com
 *     os campos; o botão + cria um item novo na mesma janela.
 *  3. Imagens (<img> e fundos): clicar abre um painel pequeno só da imagem, que
 *     grava no campo do item a que ela pertence ou, nas secções, só nesta página.
 *  4. Botões e links: clicar abre um painel pequeno com o texto e o endereço.
 */
(function () {
    'use strict';

    var CFG = window.WN_LE;
    if (!CFG || !CFG.canEdit || window.__wnLeBooted) {
        return;
    }
    window.__wnLeBooted = true;
    CFG.patches = CFG.patches || [];

    var RESUME_KEY = 'wn_le_resume';

    var state = {
        active: false,
        edit: null,           // texto em edição
        hover: null,          // { kind: 'text' | 'item' | 'image', el, … }
        lists: [],            // listas de CPT reconhecidas na página
        items: new WeakMap(), // elemento do cartão → item
        postIds: [],
        spots: [],            // sítios sem imagem num single
        modal: null,
        panel: null,          // painel da imagem aberto
        queue: Promise.resolve(),
        pending: 0,
        failed: 0,
        frame: 0,
        posts: {}
    };

    var ui = {};

    /* ── Utilidades ─────────────────────────────────────────────────── */

    function hash(str) {
        var h = 0x811c9dc5;
        for (var i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        return h.toString(16);
    }

    function make(tag, attrs, text) {
        var node = document.createElement(tag);
        Object.keys(attrs || {}).forEach(function (key) {
            node.setAttribute(key, attrs[key]);
        });
        if (text !== undefined) {
            node.textContent = text;
        }
        return node;
    }

    function escHtml(value) {
        return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    /** Compara textos sem depender de maiúsculas, espaços ou aspas tipográficas do WordPress. */
    function norm(text) {
        return String(text || '')
            .replace(/[‘’‚′]/g, "'")
            .replace(/[“”„″«»]/g, '"')
            .replace(/[–—]/g, '-')
            .replace(/-{2,}/g, '-')
            .replace(/…/g, '...')
            .replace(/[\s ]+/g, ' ')
            .trim()
            .toLowerCase();
    }

    /** Interface do WordPress e do próprio editor: nunca é editável e funciona normalmente. */
    var OWN_UI = '#wn-le-ui, .wn-le-ignore, .media-modal, .media-modal-backdrop, .media-frame, #wpadminbar, .screen-reader-shortcut, #query-monitor-main, #qm, .qm-no-js';

    function isOwnUI(node) {
        return !!(node && node.closest && node.closest(OWN_UI));
    }

    function isVisible(node) {
        var rect = node.getBoundingClientRect();
        return rect.width >= 2 && rect.height >= 2 && window.getComputedStyle(node).visibility !== 'hidden';
    }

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
                    throw new Error(json && json.data && json.data.message ? json.data.message : 'Não foi possível guardar. Recarregue a página e tente de novo.');
                }
                return json.data;
            });
    }

    /* ── Seletores (compatíveis com as edições já guardadas) ────────── */

    function buildSelector(node, useIds) {
        var parts = [];
        while (node && node.nodeType === 1 && node !== document.body) {
            if (useIds && node.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(node.id) && document.querySelectorAll('#' + node.id).length === 1) {
                parts.unshift('#' + node.id);
                break;
            }
            var index = 1;
            var sibling = node;
            while ((sibling = sibling.previousElementSibling)) {
                if (sibling.tagName === node.tagName) {
                    index++;
                }
            }
            parts.unshift(node.tagName.toLowerCase() + ':nth-of-type(' + index + ')');
            node = node.parentElement;
        }
        return parts.length ? 'body > ' + parts.join(' > ') : '';
    }

    function query(selector) {
        try {
            return selector ? document.querySelector(selector) : null;
        } catch (e) {
            return null;
        }
    }

    function selectorFor(node) {
        var withIds = buildSelector(node, true);
        return query(withIds) === node ? withIds : buildSelector(node, false);
    }

    /** Uma edição desta página sobrepõe-se à do modelo para o mesmo elemento. */
    function findPatch(selector) {
        var found = null;
        CFG.patches.forEach(function (patch) {
            if (patch.selector === selector && (!found || (patch.scope || 'page') === 'page')) {
                found = patch;
            }
        });
        return found;
    }

    function dropPatch(id) {
        CFG.patches = CFG.patches.filter(function (patch) {
            return String(patch.id) !== String(id);
        });
    }

    /* ── Reconhecer textos ──────────────────────────────────────────── */

    var INLINE = /^(A|ABBR|B|BDI|BDO|BR|CITE|CODE|DATA|DEL|DFN|EM|FONT|I|INS|KBD|LABEL|MARK|Q|S|SAMP|SMALL|SPAN|STRONG|SUB|SUP|TIME|U|VAR|WBR)$/;
    var MEDIA = /^(SVG|IMG|PICTURE|SOURCE)$/i;
    var NEVER = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|SELECT|OPTION|TEXTAREA|INPUT|VIDEO|AUDIO|CANVAS|OBJECT|HTML|BODY|SVG)$/i;
    var TEXT_BLOCK = /^(P|H[1-6]|LI|BLOCKQUOTE|FIGCAPTION|DT|DD|TD|TH|CAPTION|SUMMARY|LEGEND|BUTTON|A)$/;
    var ONE_LINE = /^(H[1-6]|A|BUTTON|SPAN|LABEL|SUMMARY|TH|STRONG|EM|SMALL|TIME)$/;

    function directText(node) {
        return Array.prototype.filter.call(node.childNodes, function (child) {
            return child.nodeType === 3 && /\S/.test(child.nodeValue);
        });
    }

    /** 'text' = só texto e formatação; 'mixed' = também tem ícones/imagens; '' = não é um texto. */
    function textKind(node) {
        if (NEVER.test(node.tagName) || node.ownerSVGElement || !/\S/.test(node.textContent || '')) {
            return '';
        }
        var kind = 'text';
        var all = node.getElementsByTagName('*');
        for (var i = 0; i < all.length; i++) {
            if (INLINE.test(all[i].tagName)) {
                continue;
            }
            if (MEDIA.test(all[i].tagName) || all[i].ownerSVGElement) {
                kind = 'mixed';
                continue;
            }
            return '';
        }
        return kind;
    }

    /**
     * O texto editável a que pertence um elemento. Sobe pela formatação
     * (negrito, spans) até ao bloco, mas nunca junta textos independentes,
     * como os links de um menu.
     */
    function textTarget(node) {
        if (!node || node.nodeType !== 1 || isOwnUI(node) || node.ownerSVGElement) {
            return null;
        }
        while (node.parentElement && node.parentElement !== document.body && INLINE.test(node.tagName)) {
            var parent = node.parentElement;
            var parentKind = textKind(parent);
            if (!parentKind || !(directText(parent).length || (parentKind === 'text' && TEXT_BLOCK.test(parent.tagName) && parent.children.length > 1))) {
                break;
            }
            node = parent;
        }

        var kind = textKind(node);
        // Um bloco à volta de um único texto (h1 > span): edita o texto interior e mantém o resto.
        while (kind && !directText(node).length) {
            var withText = Array.prototype.filter.call(node.children, function (child) {
                return /\S/.test(child.textContent || '') && !/^svg$/i.test(child.tagName);
            });
            if (withText.length === 1) {
                node = withText[0];
                kind = textKind(node);
            } else if (kind === 'text' && TEXT_BLOCK.test(node.tagName)) {
                break;
            } else {
                return null;
            }
        }
        if (!kind || !isVisible(node)) {
            return null;
        }
        if (kind === 'mixed') {
            var texts = directText(node);
            return texts.length === 1 ? { el: node, textNode: texts[0] } : null;
        }
        return { el: node, textNode: null };
    }

    /* ── Reconhecer listas de CPT ───────────────────────────────────── */

    function cleanUrl(href) {
        try {
            var url = new URL(href, window.location.href);
            return url.origin + url.pathname + url.search;
        } catch (e) {
            return '';
        }
    }

    function fileStem(src) {
        var name = String(src || '').split('?')[0].split('/').pop();
        try {
            name = decodeURIComponent(name);
        } catch (e) { /* nome com % solto: fica como está */ }
        return name.replace(/(-\d+x\d+)?\.[a-z0-9]+$/i, '');
    }

    /** Os termos de taxonomia usam o tipo 'tax:<taxonomia>'. */
    function isTax(type) {
        return type.indexOf('tax:') === 0;
    }

    function isCurrentPost(id, type) {
        return !isTax(type || '') && String(id) === String(CFG.postId);
    }

    /** data-wn-list aceita o tipo de post ou o nome da taxonomia. */
    function listType(el) {
        var type = el.getAttribute('data-wn-list') || '';
        return !canCreate(type) && canCreate('tax:' + type) ? 'tax:' + type : type;
    }

    /**
     * Junta provas de que um elemento mostra um post ou um termo: post_class()/data-wn-post,
     * links para o post, título e imagem destacada dos posts que o tema desenhou
     * (CFG.rendered). Um contentor com dois ou mais filhos, cada um com um post
     * diferente do mesmo tipo, é uma lista.
     */
    function scanLists() {
        var rendered = (CFG.rendered || []).filter(function (post) {
            return !isCurrentPost(post.id, post.type);
        });
        var byId = {};
        var byTitle = {};
        var byUrl = {};
        rendered.forEach(function (post) {
            byId[(isTax(post.type) ? 'term' : '') + post.id] = post;
            if (post.url) {
                byUrl[cleanUrl(post.url)] = post;
            }
            var key = norm(post.title);
            if (key.length > 1) {
                (byTitle[key] = byTitle[key] || []).push(post);
            }
        });

        var proofs = [];
        var explicit = new Map();

        function addProof(el, id, type) {
            id = parseInt(id, 10) || 0;
            if (!id || isCurrentPost(id, type) || type === 'page' || el.closest('nav, .menu, .sub-menu, .breadcrumb, .breadcrumbs, ' + OWN_UI)) {
                return false;
            }
            proofs.push({ el: el, id: id, type: type || '' });
            return true;
        }

        Array.prototype.forEach.call(document.body.querySelectorAll('[data-wn-post], [data-wn-term], [class*="post-"]'), function (el) {
            var cls = el.getAttribute('class') || '';
            var m = /(?:^|\s)post-(\d+)(?:\s|$)/.exec(cls);
            var id = el.getAttribute('data-wn-post') || (m && m[1]);
            var listEl = el.parentElement.closest('[data-wn-list]');
            var termId = el.getAttribute('data-wn-term');
            if (termId) {
                var taxType = byId['term' + termId] ? byId['term' + termId].type : (listEl ? listType(listEl) : '');
                if (isTax(taxType) && addProof(el, termId, taxType)) {
                    explicit.set(el, taxType + parseInt(termId, 10));
                }
                return;
            }
            if (!id) {
                return;
            }
            var t = /(?:^|\s)type-([a-z0-9_-]+)(?:\s|$)/.exec(cls);
            var type = t ? t[1] : (byId[id] ? byId[id].type : (listEl ? listType(listEl) : ''));
            if (addProof(el, id, type)) {
                explicit.set(el, String(parseInt(id, 10)));
            }
        });

        // Títulos e imagens destacadas.
        var seen = {};
        function matchTitle(el, text) {
            var key = norm(text === undefined ? el.textContent : text);
            var groups = {};
            (byTitle[key] || []).forEach(function (post) {
                (groups[post.type] = groups[post.type] || []).push(post);
            });
            var n = seen[key] = (seen[key] || 0) + 1;
            // Itens diferentes com o mesmo título: pela ordem em que aparecem.
            Object.keys(groups).forEach(function (type) {
                addProof(el, groups[type][(n - 1) % groups[type].length].id, type);
            });
        }
        if (rendered.length) {
            // Um título já alterado nesta página reconhece-se pelo texto original do tema.
            ((window.WN_LE_RUNTIME && window.WN_LE_RUNTIME.originals) || []).forEach(function (entry) {
                if (document.contains(entry.el) && norm(entry.el.textContent) !== norm(entry.text)) {
                    matchTitle(entry.el, entry.text);
                }
            });
            Array.prototype.forEach.call(document.querySelectorAll('h1, h2, h3, h4, h5, h6'), function (el) {
                matchTitle(el);
            });
            var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
                var holder = walker.currentNode.parentElement;
                if (holder && /\S/.test(walker.currentNode.nodeValue) && byTitle[norm(holder.textContent)] && !holder.closest('h1, h2, h3, h4, h5, h6, script, style')) {
                    matchTitle(holder);
                }
            }
            Array.prototype.forEach.call(document.images, function (img) {
                var stem = fileStem(img.getAttribute('src'));
                rendered.forEach(function (post) {
                    if (stem && post.thumb === stem) {
                        addProof(img, post.id, post.type);
                    }
                });
            });
        }

        // Links: os conhecidos resolvem-se aqui; os restantes, no servidor.
        var unknown = {};
        Array.prototype.forEach.call(document.querySelectorAll('a[href]'), function (a) {
            if (a.origin !== window.location.origin || a.closest('nav, .menu, .sub-menu, ' + OWN_UI)) {
                return;
            }
            var url = cleanUrl(a.href);
            if (byUrl[url]) {
                addProof(a, byUrl[url].id, byUrl[url].type);
            } else if (url !== cleanUrl(window.location.href)) {
                (unknown[url] = unknown[url] || []).push(a);
            }
        });

        // O que já se sabe fica ativo logo; a resposta do servidor completa.
        groupProofs(proofs, explicit);

        var urls = Object.keys(unknown).slice(0, 100);
        if (!urls.length) {
            return Promise.resolve();
        }
        return postAjax({ action: 'wn_le_resolve_urls', urls: JSON.stringify(urls) }).then(function (data) {
            if (!state.active) {
                return;
            }
            Object.keys(data.map || {}).forEach(function (url) {
                (unknown[cleanUrl(url)] || []).forEach(function (a) {
                    addProof(a, data.map[url].id, data.map[url].type);
                });
            });
            groupProofs(proofs, explicit);
        }).catch(function () { /* sem links resolvidos: ficam as outras provas */ });
    }

    function groupProofs(proofs, explicit) {
        var lists = [];
        var items = new WeakMap();
        var types = {};

        proofs.forEach(function (proof) {
            // Dentro de um cartão marcado, um link para outro post não conta.
            for (var n = proof.el; n && n !== document.body; n = n.parentElement) {
                if (explicit.has(n)) {
                    if (explicit.get(n) !== (isTax(proof.type) ? proof.type : '') + proof.id) {
                        return;
                    }
                    break;
                }
            }
            (types[proof.type] = types[proof.type] || []).push(proof);
        });

        function listFor(el, type) {
            for (var i = 0; i < lists.length; i++) {
                if (lists[i].el === el && lists[i].type === type) {
                    return lists[i];
                }
            }
            var list = { el: el, type: type, items: [] };
            lists.push(list);
            return list;
        }

        function addItem(list, el, id) {
            if (!items.has(el)) {
                var item = { kind: 'item', el: el, id: id, list: list };
                items.set(el, item);
                list.items.push(item);
            }
        }

        // Posts primeiro: a etiqueta de categoria dentro de um cartão de post é do post.
        Object.keys(types).sort(function (a, b) {
            return isTax(a) - isTax(b);
        }).forEach(function (type) {
            var inside = new Map(); // elemento → posts que contém
            types[type].forEach(function (proof) {
                if (isTax(type) && findItem(items, proof.el)) {
                    return;
                }
                for (var n = proof.el; n && n !== document.body; n = n.parentElement) {
                    if (!inside.has(n)) {
                        inside.set(n, new Set());
                    }
                    inside.get(n).add(proof.id);
                }
            });

            var parents = new Map();
            inside.forEach(function (ids, el) {
                if (ids.size === 1) {
                    if (!parents.has(el.parentElement)) {
                        parents.set(el.parentElement, []);
                    }
                    parents.get(el.parentElement).push({ el: el, id: Array.from(ids)[0] });
                }
            });
            parents.forEach(function (children, parent) {
                var distinct = new Set(children.map(function (child) { return child.id; }));
                if (distinct.size < 2) {
                    return;
                }
                children.sort(function (a, b) {
                    return a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
                });
                var list = listFor(parent, type);
                children.forEach(function (child) {
                    addItem(list, child.el, child.id);
                });
            });
        });

        // Um cartão marcado sozinho (lista com um só item) também conta.
        proofs.forEach(function (proof) {
            if (!explicit.has(proof.el)) {
                return;
            }
            if (findItem(items, proof.el)) {
                return;
            }
            addItem(listFor(proof.el.parentElement, proof.type), proof.el, proof.id);
        });

        // data-wn-list: funciona mesmo com a lista vazia.
        Array.prototype.forEach.call(document.querySelectorAll('[data-wn-list]'), function (el) {
            var type = listType(el);
            var known = lists.some(function (list) {
                return list.type === type && el.contains(list.el);
            });
            if (!known && type) {
                listFor(el, type);
            }
        });

        state.lists = lists;
        state.items = items;
        state.postIds = proofs.map(function (proof) { return proof.id; });
        drawPlusButtons();
    }

    function canCreate(type) {
        return (CFG.postTypes || []).some(function (t) {
            return t.slug === type;
        });
    }

    /* ── Interface ──────────────────────────────────────────────────── */

    var ICON = {
        pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
        close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
        plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>'
    };

    function buildUI() {
        var root = make('div', { id: 'wn-le-ui' });
        root.innerHTML =
            '<button type="button" id="wn-le-toggle" aria-label="Editar página" title="Editar página (Alt+E)">' +
                '<span class="wn-le-fab-icon wn-le-fab-pencil">' + ICON.pencil + '</span>' +
                '<span class="wn-le-fab-icon wn-le-fab-close">' + ICON.close + '</span>' +
            '</button>' +
            '<div id="wn-le-frame" aria-hidden="true"></div>' +
            '<div id="wn-le-chip" hidden><button type="button">Repor texto original</button></div>' +
            '<div id="wn-le-plus"></div>' +
            '<div id="wn-le-bar" role="status" hidden><strong>Clique para editar</strong><i aria-hidden="true">·</i><span></span></div>' +
            '<div id="wn-le-panel" role="dialog" aria-labelledby="wn-le-panel-title" tabindex="-1" hidden></div>' +
            '<div id="wn-le-modal" hidden></div>' +
            '<div id="wn-le-toasts" aria-live="polite"></div>';
        document.body.appendChild(root);

        ui.toggle = root.querySelector('#wn-le-toggle');
        ui.frame  = root.querySelector('#wn-le-frame');
        ui.chip   = root.querySelector('#wn-le-chip');
        ui.plus   = root.querySelector('#wn-le-plus');
        ui.bar    = root.querySelector('#wn-le-bar');
        ui.status = ui.bar.querySelector('span');
        ui.panel  = root.querySelector('#wn-le-panel');
        ui.modal  = root.querySelector('#wn-le-modal');
        ui.toasts = root.querySelector('#wn-le-toasts');
    }

    function showStatus() {
        ui.status.textContent = state.pending
            ? 'A guardar…'
            : (state.failed ? 'Há uma alteração por guardar' : 'As alterações são guardadas automaticamente');
    }

    function toast(message, type, actions, duration) {
        var node = make('div', { 'class': 'wn-le-toast is-' + (type || 'info') });
        node.appendChild(make('span', null, message));
        (actions || []).forEach(function (action) {
            var button = make('button', { type: 'button' }, action.label);
            button.addEventListener('click', function () {
                node.remove();
                action.run();
            });
            node.appendChild(button);
        });
        ui.toasts.appendChild(node);
        while (ui.toasts.children.length > 3) {
            ui.toasts.firstChild.remove();
        }
        window.setTimeout(function () {
            node.remove();
        }, duration || (actions && actions.length ? 8000 : 3500));
    }

    function showError(error) {
        toast(error.message, 'error', null, 6000);
    }

    /** Redesenha a moldura e os botões + na posição atual dos elementos. */
    function sync() {
        if (state.frame) {
            return;
        }
        state.frame = window.requestAnimationFrame(function () {
            state.frame = 0;
            if (!state.active) {
                return;
            }
            var target = state.edit ? state.edit.el : (state.hover && state.hover.el);
            var add = !state.edit && !state.panel && state.hover && state.hover.add;
            if (!state.edit) {
                ui.chip.hidden = !add;
            }
            ui.chip.firstChild.textContent = add ? 'Adicionar imagem' : 'Repor texto original';
            if (target && document.contains(target)) {
                var rect = target.getBoundingClientRect();
                var pad = state.edit || state.hover.kind === 'text' ? 4 : 0;
                ui.frame.style.transform = 'translate(' + (rect.left - pad) + 'px,' + (rect.top - pad) + 'px)';
                ui.frame.style.width = (rect.width + pad * 2) + 'px';
                ui.frame.style.height = (rect.height + pad * 2) + 'px';
                ui.frame.className = 'is-visible is-' + (state.edit ? 'editing' : state.hover.kind);
                if (add) {
                    // Dentro da imagem, para o rato lá chegar sem sair dela; à direita, longe dos textos.
                    ui.chip.style.transform = 'translate(' + Math.max(8, rect.right - ui.chip.offsetWidth - 8) + 'px,' + Math.max(40, rect.top + 8) + 'px)';
                } else if (!ui.chip.hidden) {
                    var top = rect.top - 40;
                    ui.chip.style.transform = 'translate(' + Math.max(8, rect.left - 4) + 'px,' + (top < 8 ? rect.bottom + 10 : top) + 'px)';
                }
                if (state.panel) {
                    placePanel(rect);
                }
            } else {
                ui.frame.className = '';
            }
            placePlusButtons();
        });
    }

    function drawPlusButtons() {
        ui.plus.innerHTML = '';
        state.lists.forEach(function (list) {
            if (!canCreate(list.type)) {
                return;
            }
            var button = make('button', { type: 'button', 'aria-label': 'Adicionar item', title: 'Adicionar item' });
            button.innerHTML = ICON.plus;
            button.addEventListener('click', function () {
                openCreate(list);
            });
            list.button = button;
            ui.plus.appendChild(button);
        });
        sync();
    }

    /** Um + por lista: no cartão sob o rato ou, sem rato, no último cartão. */
    function placePlusButtons() {
        state.lists.forEach(function (list) {
            if (!list.button) {
                return;
            }
            var item = state.hover && state.hover.list === list ? state.hover.item || state.hover : list.items[list.items.length - 1];
            var rect = (item ? item.el : list.el).getBoundingClientRect();
            var onScreen = rect.width > 2 && rect.bottom > 0 && rect.bottom < window.innerHeight + 20;
            list.button.style.display = onScreen && !state.edit && !state.panel ? '' : 'none';
            list.button.style.transform = 'translate(' + (rect.left + rect.width / 2 - 13) + 'px,' + (rect.bottom - 13) + 'px)';
        });
    }

    /* ── Modo de edição ─────────────────────────────────────────────── */

    function enterMode() {
        state.active = true;
        document.documentElement.classList.add('wn-le-active');
        ui.toggle.classList.add('is-active');
        ui.toggle.setAttribute('aria-label', 'Sair da edição');
        ui.toggle.title = 'Sair da edição (Alt+E)';
        ui.bar.hidden = false;
        showStatus();
        scanEmptySpots();
        return scanLists();
    }

    function exitMode() {
        finishEdit(true);
        commitPanel();
        closePanel();
        state.active = false;
        state.hover = null;
        state.lists = [];
        clearEmptySpots();
        document.documentElement.classList.remove('wn-le-active');
        ui.toggle.classList.remove('is-active');
        ui.toggle.setAttribute('aria-label', 'Editar página');
        ui.toggle.title = 'Editar página (Alt+E)';
        ui.bar.hidden = true;
        ui.chip.hidden = true;
        ui.frame.className = '';
        ui.plus.innerHTML = '';
    }

    function toggleMode() {
        if (state.active) {
            exitMode();
        } else {
            enterMode();
        }
    }

    /** Recarrega a página e volta ao mesmo ponto com a edição ligada. */
    function reload(extra) {
        var data = Object.assign({ path: CFG.pagePath, y: window.scrollY }, extra || {});
        return state.queue.then(function () {
            try {
                window.sessionStorage.setItem(RESUME_KEY, JSON.stringify(data));
            } catch (e) { /* sem sessionStorage: só não retoma */ }
            state.leaving = true;
            window.location.reload();
        });
    }

    function resume() {
        var data = null;
        try {
            data = JSON.parse(window.sessionStorage.getItem(RESUME_KEY) || 'null');
            window.sessionStorage.removeItem(RESUME_KEY);
        } catch (e) { /* ignora */ }
        if (!data || data.path !== CFG.pagePath) {
            return;
        }
        var scan = enterMode();
        window.scrollTo(0, data.y || 0);
        if (data.message) {
            toast(data.message, 'success');
        }
        if (data.created) {
            scan.then(function () {
                if (state.postIds.indexOf(data.created) === -1) {
                    toast(data.isTerm
                        ? 'O item foi criado, mas ainda não aparece aqui. Muitos temas só mostram categorias que já têm conteúdo.'
                        : 'O item foi criado, mas não aparece nesta lista. Pode ser pela ordem, por um filtro ou pelo limite de itens do tema.', 'info', null, 9000);
                }
            });
        }
    }

    /* ── Rato ───────────────────────────────────────────────────────── */

    function findItem(items, node) {
        for (var n = node; n && n !== document.body; n = n.parentElement) {
            if (items.has(n)) {
                return items.get(n);
            }
        }
        return null;
    }

    function targetAt(x, y) {
        var stack = document.elementsFromPoint(x, y);
        var top = stack[0];
        if (!top || isOwnUI(top)) {
            return null;
        }
        var item = findItem(state.items, top);
        if (item) {
            return cardImage(item, stack, x, y) || item;
        }
        // Clicar mesmo na imagem nunca edita o texto que está ao lado dela.
        var direct = top.tagName === 'IMG' ? imageTarget(top, stack, x, y) : null;
        if (direct) {
            return direct;
        }
        for (var i = 0; i < stack.length && i < 12; i++) {
            // Atravessa camadas transparentes (gradientes, links esticados), mas só no mesmo bloco.
            if (i && !(top.parentElement && top.parentElement.contains(stack[i]))) {
                break;
            }
            var text = textTarget(stack[i]);
            if (text) {
                var target = { kind: 'text', el: text.el, textNode: text.textNode };
                var link = linkOf(text.el, stack);
                return link ? { kind: 'text', el: link, link: link, text: target } : target;
            }
        }
        return imageTarget(top, stack, x, y) || emptySpotTarget(top) || iconLink(top);
    }

    /* ── Imagens ────────────────────────────────────────────────────── */

    var SITE_PARTS = 'nav, body > header, body > footer, .wp-site-blocks > header, .wp-site-blocks > footer, .site-header, .site-footer, [role="banner"], [role="contentinfo"]';
    var BG_SUFFIX = ':not(wn-bg)';
    var RT = window.WN_LE_RUNTIME;

    /**
     * Sítios sem imagem de um single: o topo da página (a secção do título) e os
     * elementos com data-wn-image. Só contam quando o post tem o campo vazio,
     * porque sem imagem o tema não deixa nenhum sinal na página.
     */
    function findEmptySpots(info) {
        var empty = info.empty.map(function (option) { return option.key; });
        var spots = Array.prototype.filter.call(document.querySelectorAll('[data-wn-image]'), function (el) {
            return keyOf(el) && !isOwnUI(el) && !findItem(state.items, el);
        }).map(function (el) {
            return { el: el, key: keyOf(el) };
        });
        var marked = spots.map(function (spot) { return spot.key; });
        var free = empty.filter(function (key) { return marked.indexOf(key) === -1; });
        var hero = free.length ? heroOf(info.title) : null;
        if (hero && !hasImage(hero) && !hero.querySelector('[data-wn-image]')) {
            spots.push({ el: hero, key: free[0] });
        }
        return spots;

        /** "meta:banner" serve também para um campo que o servidor encontrou sem estar declarado. */
        function keyOf(el) {
            var key = el.getAttribute('data-wn-image');
            return [key, key.replace(/^meta:/, 'raw:')].filter(function (k) { return empty.indexOf(k) !== -1; })[0] || '';
        }
    }

    /** A secção a toda a largura que tem o título do post. */
    function heroOf(postTitle) {
        var name = norm(postTitle);
        var title = name && Array.prototype.filter.call(document.querySelectorAll('h1, .entry-title, .wp-block-post-title, .product_title'), function (node) {
            return norm(node.textContent) === name && isShown(node) && !node.closest(SITE_PARTS);
        })[0];
        for (var n = title && title.parentElement; n && n !== document.body; n = n.parentElement) {
            var rect = n.getBoundingClientRect();
            if (rect.height > window.innerHeight * 1.5) {
                return null;
            }
            if (rect.height >= 120 && (/^(SECTION|HEADER)$/.test(n.tagName) || rect.width >= document.documentElement.clientWidth * 0.9)) {
                return n;
            }
        }
        return null;
    }

    function hasImage(el) {
        return [el].concat(Array.prototype.slice.call(el.getElementsByTagName('*'))).some(function (node) {
            if (node.tagName === 'IMG' || node.tagName === 'VIDEO') {
                var rect = node.getBoundingClientRect();
                return rect.width >= 80 && rect.height >= 80;
            }
            return window.getComputedStyle(node).backgroundImage.indexOf('url(') !== -1 && RT.sources(node, true).length > 0;
        });
    }

    function scanEmptySpots() {
        state.spots = [];
        if (!RT || !CFG.singleType || !canPickMedia()) {
            return;
        }
        loadImageInfo(pageOwner(), [], 'single').then(function (info) {
            state.spots = state.active ? findEmptySpots(info) : [];
            state.spots.forEach(function (spot) {
                spot.el.classList.add('wn-le-spot');
            });
        }).catch(function () { /* sem os dados do post, o resto da edição continua */ });
    }

    function clearEmptySpots() {
        state.spots.forEach(function (spot) {
            spot.el.classList.remove('wn-le-spot');
        });
        state.spots = [];
    }

    function emptySpotTarget(top) {
        if (top.closest('a[href], button, [role="button"], label, input, select, textarea, iframe, video, ' + SITE_PARTS) || window.getComputedStyle(top).cursor === 'pointer') {
            return null;
        }
        var spot = state.spots.filter(function (other) { return other.el.contains(top); })[0];
        return spot ? { kind: 'image', el: spot.el, image: null, owner: pageOwner(), add: spot.key } : null;
    }

    /** O post do single aberto. */
    function pageOwner() {
        return { id: parseInt(CFG.postId, 10), type: CFG.singleType };
    }

    /** A imagem que se vê sob o rato, em <img> ou em fundo CSS. */
    function imageTarget(top, stack, x, y) {
        if (!RT || top.ownerSVGElement || top.closest('svg, button, [role="button"], label, input, select, textarea, iframe, video, ' + SITE_PARTS)) {
            return null;
        }
        var found = imageAt(stack, x, y);
        var target = found && imageFor(found.el, found.bg, top);
        var item = target && itemOfImage(target.image);
        return item ? itemImage(item, target.el, target.image) : target;
    }

    /**
     * Uma imagem fora da lista que é de um dos itens: a foto ao lado que muda com o
     * item ativo, por exemplo. Reconhece-se pelo mesmo ficheiro dentro de um só cartão.
     */
    function itemOfImage(image) {
        var names = RT.names(image.el, image.bg);
        var found = [];
        state.lists.forEach(function (list) {
            list.items.forEach(function (item) {
                var has = Array.prototype.some.call(item.el.querySelectorAll('img'), function (img) {
                    return RT.names(img, false).some(function (name) { return names.indexOf(name) !== -1; });
                });
                if (has && !found.some(function (other) { return other.id === item.id && other.list.type === list.type; })) {
                    found.push(item);
                }
            });
        });
        return found.length === 1 ? found[0] : null;
    }

    function itemImage(item, node, image) {
        return { kind: 'image', el: node, image: image, item: item, owner: { id: item.id, type: item.list.type }, list: item.list };
    }

    /** A primeira imagem visível na pilha de elementos sob o rato. */
    function imageAt(stack, x, y) {
        // Imagens com pointer-events: none não aparecem em elementsFromPoint.
        var hidden = Array.prototype.filter.call(document.images, function (img) {
            var rect = img.getBoundingClientRect();
            return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom && stack.indexOf(img) === -1 && isShown(img) && window.getComputedStyle(img).pointerEvents === 'none';
        });
        for (var i = 0; i < stack.length; i++) {
            var node = stack[i];
            if (node === document.body || node === document.documentElement) {
                break;
            }
            var css = window.getComputedStyle(node);
            var img = node.tagName === 'IMG' ? node : hidden.filter(function (other) { return node.contains(other); })[0];
            // Fotos empilhadas (sliders, trocas ao passar o rato): as invisíveis não contam.
            if (img && isShown(img)) {
                return { el: img, bg: false };
            }
            if (node.tagName === 'IMG') {
                continue;
            }
            if (css.backgroundImage.indexOf('url(') !== -1 && RT.sources(node, true).length && isShown(node)) {
                return { el: node, bg: true };
            }
            // Um bloco opaco tapa o que está por baixo.
            if (/^(IFRAME|VIDEO|CANVAS)$/.test(node.tagName) || isOpaque(css)) {
                break;
            }
        }
        return null;
    }

    function isShown(node) {
        if (!isVisible(node)) {
            return false;
        }
        for (var n = node; n && n !== document.body; n = n.parentElement) {
            if (parseFloat(window.getComputedStyle(n).opacity) < 0.05) {
                return false;
            }
        }
        return true;
    }

    function isOpaque(css) {
        var parts = (css.backgroundColor.match(/[\d.]+/g) || []).map(Number);
        return parts.length >= 3 && (parts.length < 4 || parts[3] > 0.9) && parseFloat(css.opacity) > 0.9;
    }

    /** Num single, a imagem é do post; nas outras páginas, troca-se só nessa página. */
    function imageFor(el, bg, top) {
        var hover = state.hover;
        var rect = el.getBoundingClientRect();
        if (isOwnUI(el) || !isShown(el) || el.closest(SITE_PARTS)) {
            return null;
        }
        // Setas e outros controlos do tema por cima da imagem continuam a funcionar.
        if (top !== el && !top.contains(el) && window.getComputedStyle(top).cursor === 'pointer' && window.getComputedStyle(el).cursor !== 'pointer') {
            var cover = top.getBoundingClientRect();
            if (cover.width * cover.height < rect.width * rect.height * 0.6) {
                return null;
            }
        }
        if (hover && hover.el === el && hover.image && hover.image.bg === bg) {
            return hover;
        }
        var image = { el: el, bg: bg };
        if (CFG.singleType && !imagePatchOf(image)) {
            return isPostImage(el, rect)
                ? { kind: 'image', el: el, image: image, owner: pageOwner() }
                : null;
        }
        return canPickMedia() && rect.width >= 40 && rect.height >= 40 ? { kind: 'image', el: el, image: image } : null;
    }

    /** Num single ficam de fora ícones e imagens que levam a outra página. */
    function isPostImage(el, rect) {
        if (rect.width < 80 || rect.height < 80) {
            return false;
        }
        var link = el.closest('a[href]');
        return !link || /^(#|$)/.test(link.getAttribute('href')) || /\.(jpe?g|png|gif|webp|avif|svg)$/i.test(link.pathname) ||
            cleanUrl(link.href) === cleanUrl(window.location.href);
    }

    function canPickMedia() {
        return !!(RT && CFG.canMedia && window.wp && window.wp.media);
    }

    function imageSelector(image) {
        return selectorFor(image.el) + (image.bg ? BG_SUFFIX : '');
    }

    function imagePatchOf(image) {
        var patch = findPatch(imageSelector(image));
        return patch && RT.imagePatch(patch.html) ? patch : null;
    }

    function pickImage(done) {
        var frame = window.wp.media({
            title: 'Trocar imagem',
            library: { type: 'image' },
            button: { text: 'Usar esta imagem' },
            multiple: false
        });
        frame.on('select', function () {
            var att = frame.state().get('selection').toJSON()[0];
            if (att) {
                done(att);
            }
        });
        frame.open();
    }

    /** O tamanho mais leve que chega para o espaço da imagem, sem cortes. */
    function sizeFor(att, el) {
        var needed = Math.max(1200, el.getBoundingClientRect().width * 2);
        var sizes = Object.keys(att.sizes || {}).map(function (key) {
            return att.sizes[key];
        }).filter(function (size) {
            return size.width >= needed && Math.abs(size.width / size.height - att.width / att.height) < 0.02;
        }).sort(function (a, b) {
            return a.width - b.width;
        });
        return sizes.length ? sizes[0].url : att.url;
    }

    /** Outras cópias da mesma imagem na página, como a miniatura que só aparece no telemóvel. */
    function twinsOf(image) {
        var names = RT.names(image.el, image.bg);
        return Array.prototype.filter.call(document.images, function (img) {
            return img !== image.el && !isOwnUI(img) && !img.closest(SITE_PARTS) && RT.names(img, false).some(function (name) {
                return names.indexOf(name) !== -1;
            });
        }).map(function (img) {
            return { el: img, bg: false };
        });
    }

    function changeImage(image, chosen, message, twins) {
        var edits = [image].concat(twins || []).map(function (one) {
            var old = imagePatchOf(one);
            var from = old ? RT.imagePatch(old.html).from : (RT.names(one.el, one.bg)[0] || '');
            var edit = { el: one.el, selector: imageSelector(one), outer: one.el.outerHTML, patch: old, from: from };
            edit.html = make('img', { 'data-wn-le-image': one.bg ? 'bg' : 'img', 'data-from': from, src: chosen.url, alt: chosen.alt }).outerHTML;
            edit.restore = RT.swapImage(one.el, { bg: one.bg, from: from, url: chosen.url, alt: chosen.alt });
            return edit;
        });
        sync();
        saveImage(edits, message || 'Imagem trocada.');
    }

    /** Corre uma tarefa por cada edição, uma a seguir à outra. */
    function eachInTurn(list, job) {
        return list.reduce(function (chain, one) {
            return chain.then(function () { return job(one); });
        }, Promise.resolve());
    }

    function saveImage(edits, message) {
        var main = edits[0];
        enqueue(function () {
            return eachInTurn(edits, function (edit) {
                return savePatch(edit, edit.html, edit.patch ? edit.patch.scope : 'page').then(function (patch) {
                    edit.saved = patch;
                });
            }).then(function () {
                var actions = [{
                    label: 'Anular',
                    run: function () {
                        edits.forEach(function (edit) { edit.restore(); });
                        enqueue(function () {
                            return eachInTurn(edits, function (edit) {
                                return edit.patch ? savePatch(edit, edit.patch.html, edit.patch.scope) : deletePatch(edit.saved.id);
                            });
                        }).then(function () {
                            toast('Alteração anulada.', 'success');
                        }, showError);
                    }
                }];
                if (CFG.template && main.from && main.saved.scope !== 'type' && edits.length === 1) {
                    actions.push({ label: 'Aplicar a todos: ' + CFG.template.label, run: function () { applyToAll(main, main.saved); } });
                }
                toast(message, 'success', actions);
            });
        }).then(function () {
            setFailed(main, false);
        }, function (error) {
            setFailed(main, true);
            toast(error.message, 'error', [{ label: 'Tentar de novo', run: function () { saveImage(edits, message); } }], 15000);
        });
    }

    function restoreImage(image, twins) {
        var patches = [image].concat(twins || []).map(imagePatchOf).filter(Boolean);
        if (!patches.length || (patches[0].scope === 'type' && !window.confirm('Esta imagem está aplicada a todas as páginas deste tipo. Repor a original em todas?'))) {
            return;
        }
        enqueue(function () {
            return eachInTurn(patches, function (patch) { return deletePatch(patch.id); });
        }).then(function () {
            return reload({ message: 'Imagem original reposta.' });
        }).catch(showError);
    }

    /* ── Painel da imagem ───────────────────────────────────────────── */

    var PAGE_KEY = 'page'; // "Só nesta página": troca guardada como edição da página

    function ownerParams(owner) {
        return isTax(owner.type) ? { term_id: String(owner.id) } : { post_id: String(owner.id) };
    }

    /** Campos onde se pode gravar a imagem: os que a têm e os vazios. */
    function loadImageInfo(owner, urls, place) {
        return postAjax(Object.assign({ action: 'wn_le_image_info', urls: JSON.stringify(urls), place: place }, ownerParams(owner)));
    }

    function imageUrls(image) {
        return RT.sources(image.el, image.bg).concat(image.bg ? [] : image.el.currentSrc || []).filter(function (url) {
            return url && !/^data:/i.test(url);
        });
    }

    /**
     * Janela pequena ao lado da imagem clicada. Num item de CPT ou categoria grava
     * no campo do item; nas outras imagens, só nesta página.
     */
    function openPanel(target) {
        finishEdit(true);
        closePanel();

        var owner = target.owner || null;
        var image = target.image || null;
        var patch = image && imagePatchOf(image);
        var panel = { target: target, saving: false };
        state.panel = panel;
        state.hover = target;

        ui.panel.innerHTML = '';
        var head = ui.panel.appendChild(make('header'));
        var titles = head.appendChild(make('div'));
        titles.appendChild(make('h2', { id: 'wn-le-panel-title' }, 'Imagem'));
        var close = head.appendChild(make('button', { type: 'button', 'class': 'wn-le-x', 'aria-label': 'Fechar' }));
        close.innerHTML = ICON.close;
        close.addEventListener('click', closePanel);
        var body = ui.panel.appendChild(make('div', { 'class': 'wn-le-panel-body' }));
        ui.panel.hidden = false;
        ui.panel.focus({ preventScroll: true });

        // Uma imagem já trocada só nesta página continua a ser da página.
        if (!owner || patch) {
            paint([pageOption()]);
            return;
        }

        body.appendChild(make('p', { 'class': 'wn-le-note' }, 'A carregar…'));
        sync();
        loadImageInfo(owner, image ? imageUrls(image) : [], target.item ? 'card' : 'single').then(function (info) {
            if (state.panel !== panel) {
                return;
            }
            panel.info = info;
            titles.appendChild(make('p', { title: info.title }, 'De: ' + info.title));
            var asked = function (option) { return !!target.add && option.key === target.add; };
            var options = info.found
                .concat(info.empty.filter(asked))
                .concat(info.empty.filter(function (option) { return !asked(option); }));
            // Uma imagem fixa do tema não está em nenhum campo. Um fundo num cartão não se
            // troca só na página: passaria para outro item quando a lista mudasse de ordem.
            if (image && !info.found.length && !(image.bg && target.item)) {
                options.push(pageOption());
            }
            paint(options);
        }).catch(function (error) {
            if (state.panel === panel) {
                body.innerHTML = '';
                body.appendChild(make('p', { 'class': 'wn-le-note is-warning' }, error.message));
                sync();
            }
        });

        function pageOption() {
            return { key: PAGE_KEY, label: 'Só nesta página', url: imageUrls(image)[0] || '', alt: image.bg ? '' : image.el.getAttribute('alt') || '' };
        }

        function paint(options, chosen) {
            var option = chosen || options[0];
            var info = panel.info;
            var isPage = !!option && option.key === PAGE_KEY;
            var actions = make('div', { 'class': 'wn-le-panel-actions' });
            body.innerHTML = '';

            if (option) {
                var preview = body.appendChild(make('button', { type: 'button', 'class': 'wn-le-preview', 'aria-label': option.url ? 'Trocar imagem' : 'Escolher imagem' }));
                if (option.url) {
                    preview.appendChild(make('img', { src: option.url, alt: '' }));
                } else {
                    preview.innerHTML = ICON.plus;
                    preview.appendChild(make('span', null, 'Sem imagem'));
                }
                preview.disabled = !canPickMedia();
                preview.addEventListener('click', function () { choose(option); });
            }

            if (options.length > 1) {
                var select = row('Campo', make('select', { 'class': 'wn-le-input' }));
                options.forEach(function (other, index) {
                    select.appendChild(make('option', { value: String(index) }, other.label + (other.url || other.key === PAGE_KEY ? '' : ' (vazio)')));
                });
                select.value = String(options.indexOf(option));
                select.addEventListener('change', function () {
                    paint(options, options[+select.value]);
                    body.querySelector('select').focus({ preventScroll: true });
                });
            } else if (option && !isPage) {
                row('Campo', make('span', { 'class': 'wn-le-value', title: option.label }, option.label));
            }

            // Um ficheiro que o campo guarda só como endereço não tem texto alternativo próprio.
            if (option && option.url && (isPage ? !image.bg : /^\d+$/.test(option.value))) {
                var alt = row('Texto alt', make('input', { 'class': 'wn-le-input', type: 'text', placeholder: 'Descreva a imagem' }));
                alt.value = option.alt || '';
                alt.addEventListener('change', function () { saveAlt(option, alt.value.trim()); });
                alt.addEventListener('keydown', function (event) {
                    if (event.key === 'Enter') {
                        alt.blur();
                    }
                });
            }

            if (info && !option) {
                body.appendChild(make('p', { 'class': 'wn-le-note' }, image
                    ? 'Não encontrei o campo onde esta imagem está guardada. Troque-a no item completo.'
                    : 'O tema mostra isto porque falta uma imagem neste item, mas ainda não sei em que campo fica. Escolha-a uma vez no item completo; depois já se troca aqui.'));
            } else if (info && image && !info.found.length) {
                body.appendChild(make('p', { 'class': 'wn-le-note' }, isPage
                    ? 'Não encontrei o campo desta imagem no item: a troca fica só nesta página.'
                    : 'A imagem atual não está em nenhum campo deste item. Confirme onde guardar a nova.'));
            }

            if (option && !canPickMedia()) {
                body.appendChild(make('p', { 'class': 'wn-le-note' }, 'A sua conta não pode enviar imagens.'));
            } else if (option) {
                button(option.url ? 'Trocar imagem' : 'Escolher imagem', ' is-primary', function () { choose(option); });
                if (option.url && !isPage) {
                    button('Remover', '', function () { saveField(option, { image: '0' }, 'Imagem removida.'); });
                }
            }
            if (patch) {
                button('Repor original', '', function () { restoreImage(image, target.item ? twinsOf(image) : []); });
            }
            if (!option && target.item) {
                button('Editar textos do item', '', function () {
                    closePanel();
                    openItem(target.item);
                });
            }
            if (actions.children.length) {
                body.appendChild(actions);
            }
            if (info && info.editLink) {
                body.appendChild(make('div', { 'class': 'wn-le-links' })).appendChild(
                    make('a', { href: info.editLink, target: '_blank', rel: 'noopener' }, 'Abrir item completo no WordPress ↗'));
            }
            sync();

            function button(label, cls, run) {
                actions.appendChild(make('button', { type: 'button', 'class': 'wn-le-btn' + cls }, label)).addEventListener('click', run);
            }
        }

        function row(label, control) {
            var wrap = body.appendChild(make('label', { 'class': 'wn-le-row' }));
            wrap.appendChild(make('span', null, label));
            return wrap.appendChild(control);
        }

        function choose(option) {
            if (panel.saving) {
                return;
            }
            pickImage(function (att) {
                if (option.key === PAGE_KEY) {
                    closePanel();
                    changeImage(image, { url: sizeFor(att, image.el), alt: att.alt || '' }, '', target.item ? twinsOf(image) : []);
                } else {
                    saveField(option, { image: String(att.id) }, 'Imagem trocada.');
                }
            });
        }

        /** Grava no item e recarrega: o tema pode mostrar o campo de outra forma. */
        function saveField(option, params, message) {
            if (panel.saving) {
                return;
            }
            panel.saving = true;
            ui.panel.classList.add('is-saving');
            enqueue(function () {
                return postImage(option, params);
            }).then(function () {
                return reload({ message: message });
            }).catch(function (error) {
                panel.saving = false;
                ui.panel.classList.remove('is-saving');
                showError(error);
            });
        }

        function saveAlt(option, value) {
            if (panel.saving || value === (option.alt || '')) {
                return;
            }
            if (option.key === PAGE_KEY) {
                option.alt = value;
                changeImage(image, { url: option.url, alt: value }, 'Texto alternativo guardado.');
                return;
            }
            enqueue(function () {
                return postImage(option, { alt: value });
            }).then(function () {
                option.alt = value;
                if (image && !image.bg) {
                    image.el.setAttribute('alt', value);
                }
                toast('Texto alternativo guardado.', 'success');
            }, showError);
        }

        function postImage(option, params) {
            return postAjax(Object.assign({
                action: 'wn_le_save_image',
                key: option.key,
                value: option.value,
                page_path: CFG.pagePath,
                page_url: CFG.pageUrl
            }, ownerParams(owner), params));
        }
    }

    /** Sair do painel clicando fora grava o que se escreveu, como nos textos. */
    function commitPanel() {
        if (state.panel && state.panel.commit) {
            state.panel.commit();
        }
    }

    function closePanel() {
        var panel = state.panel;
        if (!panel || panel.saving) {
            return;
        }
        // Grava o texto alternativo que se estava a escrever.
        if (ui.panel.contains(document.activeElement)) {
            document.activeElement.blur();
        }
        state.panel = null;
        state.hover = null;
        ui.panel.hidden = true;
        ui.panel.innerHTML = '';
        sync();
    }

    /* ── Painel de botões e links ───────────────────────────────────── */

    /** O link a que pertence um texto, ou o que está sob o rato no meio de um parágrafo. */
    function linkOf(el, stack) {
        var link = el.closest('a[href]') || stack.filter(function (node) {
            return node.tagName === 'A' && node.hasAttribute('href') && el.contains(node);
        })[0] || null;
        // O título de um post com link: o texto é do post e o endereço é automático.
        return link && !bindingOf(el) ? link : null;
    }

    /** Link só com um ícone (redes sociais, WhatsApp). Setas e separadores do tema ficam de fora. */
    function iconLink(top) {
        var link = top.closest('a[href]');
        return link && !/^\s*(#|javascript:|$)/i.test(link.getAttribute('href')) && isVisible(link)
            ? { kind: 'text', el: link, link: link } : null;
    }

    /** Aceita páginas do site, #secções, endereços, emails e telefones. Devolve '' se não servir. */
    function cleanHref(value) {
        var href = value.trim();
        if (/^(javascript|data|vbscript):/i.test(href.replace(/[\s\u0000-\u001f]+/g, ''))) {
            return '';
        }
        if (/^[^\s@\/:]+@[^\s@\/]+\.[a-z]+$/i.test(href)) {
            return 'mailto:' + href;
        }
        if (/^\+?\d[\d\s().-]{6,}$/.test(href)) {
            return 'tel:' + href.replace(/[^\d+]/g, '');
        }
        return /^[\w-]+(\.[\w-]+)*\.[a-z]{2,}([\/?#:]|$)/i.test(href) ? 'https://' + href : href;
    }

    /** Os textos do link, se forem um só (alguns temas repetem-no para o animar). */
    function linkTexts(link) {
        var walker = document.createTreeWalker(link, NodeFilter.SHOW_TEXT);
        var nodes = [];
        while (walker.nextNode()) {
            if (/\S/.test(walker.currentNode.nodeValue) && !walker.currentNode.parentElement.closest('svg, style, script')) {
                nodes.push(walker.currentNode);
            }
        }
        return nodes.every(function (node) { return norm(node.nodeValue) === norm(nodes[0].nodeValue); }) ? nodes : [];
    }

    function openLinkPanel(target, x, y) {
        finishEdit(true);
        closePanel();

        var link = target.link;
        var selector = selectorFor(link);
        var edit = { el: link, selector: selector, outer: link.outerHTML, patch: findPatch(selector) };
        var texts = linkTexts(link);
        var before = {
            text: texts.length ? texts[0].nodeValue.replace(/\s+/g, ' ').trim() : '',
            href: link.getAttribute('href') || '',
            blank: link.getAttribute('target') === '_blank'
        };
        var panel = { target: target, saving: false, commit: commit };
        state.panel = panel;
        state.hover = target;

        ui.panel.innerHTML = '';
        var head = ui.panel.appendChild(make('header'));
        head.appendChild(make('h2', { id: 'wn-le-panel-title' }, 'Botão ou link'));
        var close = head.appendChild(make('button', { type: 'button', 'class': 'wn-le-x', 'aria-label': 'Fechar' }));
        close.innerHTML = ICON.close;
        close.addEventListener('click', closePanel);
        var body = ui.panel.appendChild(make('div', { 'class': 'wn-le-panel-body' }));

        var text = texts.length ? row('Texto', make('input', { 'class': 'wn-le-input', type: 'text' })) : null;
        if (text) {
            text.value = before.text;
        }
        var href = row('Link', make('input', { 'class': 'wn-le-input', type: 'text', inputmode: 'url', spellcheck: 'false', placeholder: 'https://…, /pagina/ ou #seccao' }));
        href.value = before.href;
        var blank = row('Novo separador', make('input', { type: 'checkbox', 'class': 'wn-le-switch', role: 'switch' }));
        blank.checked = before.blank;

        if (link.closest(SITE_PARTS)) {
            body.appendChild(make('p', { 'class': 'wn-le-note' }, 'Está no menu, cabeçalho ou rodapé: a alteração fica só nesta página. Para mudar em todo o site, use o painel do WordPress.'));
        }
        var actions = body.appendChild(make('div', { 'class': 'wn-le-panel-actions' }));
        button('Guardar', ' is-primary', function () {
            if (commit()) {
                closePanel();
            }
        });
        if (edit.patch) {
            button('Repor original', '', restore);
        } else {
            button('Cancelar', '', closePanel);
        }
        var links = body.appendChild(make('div', { 'class': 'wn-le-links' }));
        var open = links.appendChild(make('a', { target: '_blank', rel: 'noopener' }, 'Abrir link ↗'));
        href.addEventListener('input', showOpen);
        showOpen();
        if (!text && target.text) {
            var inline = links.appendChild(make('button', { type: 'button', 'class': 'is-plain' }, 'Editar o texto'));
            inline.addEventListener('click', function () {
                commit();
                closePanel();
                startEdit(target.text, x, y);
            });
        }

        ui.panel.hidden = false;
        sync();
        href.focus({ preventScroll: true });
        href.select();

        function row(label, control) {
            var wrap = body.appendChild(make('label', { 'class': 'wn-le-row' }));
            wrap.appendChild(make('span', null, label));
            control.addEventListener('keydown', function (event) {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    if (commit()) {
                        closePanel();
                    }
                }
            });
            return wrap.appendChild(control);
        }

        function button(label, cls, run) {
            actions.appendChild(make('button', { type: 'button', 'class': 'wn-le-btn' + cls }, label)).addEventListener('click', run);
        }

        function showOpen() {
            var value = cleanHref(href.value);
            open.hidden = !value || value === '#';
            open.setAttribute('href', value || '#');
        }

        /** Grava se algo mudou. Devolve false se houver um erro por corrigir. */
        function commit() {
            var next = {
                text: text ? text.value.replace(/\s+/g, ' ').trim() : '',
                href: href.value.trim() === before.href ? before.href : cleanHref(href.value),
                blank: blank.checked
            };
            if (next.text === before.text && next.href === before.href && next.blank === before.blank) {
                return true;
            }
            if (!next.href || (text && !next.text)) {
                showError(new Error(!next.href ? 'Escreva um link válido. A alteração não foi guardada.' : 'O texto não pode ficar vazio. A alteração não foi guardada.'));
                return false;
            }
            panel.commit = null;
            saveLink(edit, texts, next);
            return true;
        }

        function restore() {
            if (edit.patch.scope === 'type' && !window.confirm('Este botão está aplicado a todas as páginas deste tipo. Repor o original em todas?')) {
                return;
            }
            panel.commit = null;
            enqueue(function () {
                return deletePatch(edit.patch.id);
            }).then(function () {
                return reload({ message: 'Botão original reposto.' });
            }).catch(showError);
        }
    }

    /** Muda o link na página, sem substituir o elemento, e grava-o como edição. */
    function saveLink(edit, texts, next) {
        var link = edit.el;
        var oldTexts = texts.map(function (node) { return node.nodeValue; });
        var oldAttrs = ['href', 'target', 'rel'].map(function (name) { return [name, link.getAttribute(name)]; });
        var wasBlank = link.getAttribute('target') === '_blank';

        texts.forEach(function (node) {
            node.nodeValue = /^\s*/.exec(node.nodeValue)[0] + next.text + /\s*$/.exec(node.nodeValue)[0];
        });
        link.setAttribute('href', next.href);
        if (next.blank && !wasBlank) {
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener');
        } else if (!next.blank && wasBlank) {
            link.removeAttribute('target');
        }
        edit.html = link.outerHTML;
        send();

        function send() {
            // O servidor apaga as edições de textos dentro do link: passam a estar nesta.
            var inner = CFG.patches.filter(function (patch) {
                return patch.scope !== 'type' && patch.selector.indexOf(edit.selector + ' > ') === 0;
            });
            enqueue(function () {
                return savePatch(edit, edit.html, edit.patch ? edit.patch.scope : 'page').then(function (patch) {
                    inner.forEach(function (other) { dropPatch(other.id); });
                    var actions = [{ label: 'Anular', run: function () { undo(patch, inner.length); } }];
                    if (CFG.template && patch.scope !== 'type') {
                        actions.push({ label: 'Aplicar a todos: ' + CFG.template.label, run: function () { applyToAll(edit, patch); } });
                    }
                    toast('Botão guardado.', 'success', actions);
                });
            }).then(function () {
                setFailed(edit, false);
            }, function (error) {
                setFailed(edit, true);
                toast(error.message, 'error', [{ label: 'Tentar de novo', run: send }], 15000);
            });
        }

        function undo(patch, hadInner) {
            texts.forEach(function (node, index) { node.nodeValue = oldTexts[index]; });
            oldAttrs.forEach(function (attr) {
                if (attr[1] === null) {
                    link.removeAttribute(attr[0]);
                } else {
                    link.setAttribute(attr[0], attr[1]);
                }
            });
            enqueue(function () {
                return edit.patch || hadInner ? savePatch(edit, edit.outer, edit.patch ? edit.patch.scope : 'page') : deletePatch(patch.id);
            }).then(function () {
                toast('Alteração anulada.', 'success');
            }, showError);
        }
    }

    /** Ao lado da imagem, do lado em que houver espaço; sem espaço, por cima dela. */
    function placePanel(rect) {
        var gap = 12;
        var width = ui.panel.offsetWidth;
        var page = document.documentElement.clientWidth;
        var left = rect.right + gap;
        if (left + width + gap > page) {
            left = rect.left >= width + gap * 2 ? rect.left - width - gap : rect.right - width - gap;
        }
        left = Math.max(gap, Math.min(left, page - width - gap));
        var top = Math.max(gap, Math.min(rect.top, window.innerHeight - ui.panel.offsetHeight - gap));
        ui.panel.style.transform = 'translate(' + Math.round(left) + 'px,' + Math.round(top) + 'px)';
    }

    /**
     * A imagem de um cartão sob o rato, ou o sítio onde o tema põe um ícone quando ela
     * falta. Sobre os textos do cartão não há imagem: abre-se a janela do item.
     */
    function cardImage(item, stack, x, y) {
        if (!RT) {
            return null;
        }
        var inside = stack.filter(function (node) { return node !== item.el && item.el.contains(node); });
        if (inside.some(function (node) { return directText(node).length || textKind(node) === 'text'; })) {
            return null;
        }
        var found = imageAt(stack, x, y);
        if (found && item.el.contains(found.el)) {
            var rect = found.el.getBoundingClientRect();
            if (rect.width >= 40 && rect.height >= 40) {
                return itemImage(item, found.el, found);
            }
        }
        var spot = null;
        inside.some(function (node) {
            for (var n = node; n && n !== item.el && !/\S/.test(n.textContent || ''); n = n.parentElement) {
                spot = isPlaceholder(n) ? n : spot;
            }
            return spot;
        });
        return spot ? itemImage(item, spot, null) : null;
    }

    /** Bloco sem texto com um ícone, ou com nome de imagem, que ocupa o lugar dela no cartão. */
    function isPlaceholder(node) {
        var rect = node.getBoundingClientRect();
        if (rect.width < 40 || rect.height < 40) {
            return false;
        }
        var svg = /^svg$/i.test(node.tagName) ? node : node.querySelector('svg');
        if (svg) {
            var size = svg.getBoundingClientRect();
            return size.width >= 32 && size.height >= 32;
        }
        return node.hasAttribute('data-wn-image') ||
            (rect.height >= 80 && /image|img|thumb|media|photo|foto|picture|placeholder/i.test(node.getAttribute('class') || ''));
    }

    function onPointerMove(event) {
        // Sobre a interface do editor mantém o cartão ativo, para o rato chegar ao +.
        if (!state.active || state.edit || state.modal || state.panel || isOwnUI(event.target)) {
            return;
        }
        var next = targetAt(event.clientX, event.clientY);
        if ((next && next.el) !== (state.hover && state.hover.el)) {
            state.hover = next;
            sync();
        }
    }

    /** Não deixa sliders e menus do tema reagirem ao clique num texto editável. */
    function onPressCapture(event) {
        if (!state.active || isOwnUI(event.target)) {
            return;
        }
        if ((state.edit && state.edit.host.contains(event.target)) || targetAt(event.clientX, event.clientY)) {
            event.stopPropagation();
        }
    }

    function onClickCapture(event) {
        if (!state.active || isOwnUI(event.target)) {
            return;
        }
        if (state.edit && state.edit.host.contains(event.target)) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        var target = targetAt(event.clientX, event.clientY);
        commitPanel();
        closePanel();
        if (target || state.panel) {
            event.preventDefault();
            event.stopPropagation();
            if (state.panel) {
                return; // ainda a guardar
            }
            if (target.kind === 'item') {
                openItem(target);
            } else if (target.kind === 'image') {
                openPanel(target);
            } else if (target.link) {
                openLinkPanel(target, event.clientX, event.clientY);
            } else {
                startEdit(target, event.clientX, event.clientY);
            }
            return;
        }
        // Setas, separadores e acordeões funcionam; só a navegação fica parada.
        if (event.target.closest && event.target.closest('a[href]')) {
            event.preventDefault();
        }
    }

    function blockWhileActive(event) {
        if (state.active && !isOwnUI(event.target)) {
            event.preventDefault();
            event.stopPropagation();
        }
    }

    function cancelEvent(event) {
        event.preventDefault();
    }

    /* ── Textos ─────────────────────────────────────────────────────── */

    var AUTO_FIELDS = [
        ['title', '.entry-title, .wp-block-post-title, .post-title, .product_title'],
        ['excerpt', '.entry-summary, .wp-block-post-excerpt, .post-excerpt']
    ];

    /** Campo do post a que o texto pertence (título, resumo ou data-wn-field). */
    function bindingOf(node) {
        var holder = node.closest('[data-wn-post]');
        var id = holder ? parseInt(holder.getAttribute('data-wn-post'), 10) : 0;
        for (var n = node; !id && n && n !== document.body; n = n.parentElement) {
            var m = /(?:^|\s)post-(\d+)(?:\s|$)/.exec(n.getAttribute('class') || '');
            id = m ? parseInt(m[1], 10) : 0;
        }
        id = id || parseInt(CFG.postId, 10) || 0;
        if (!id) {
            return null;
        }
        var explicit = node.closest('[data-wn-field]');
        if (explicit) {
            return { id: id, key: explicit.getAttribute('data-wn-field') };
        }
        for (var i = 0; i < AUTO_FIELDS.length; i++) {
            if (node.closest(AUTO_FIELDS[i][1])) {
                return { id: id, key: AUTO_FIELDS[i][0] };
            }
        }
        return null;
    }

    function fieldOf(post, key) {
        if (key === 'title' || key === 'excerpt') {
            return post.supports[key] ? { type: key === 'title' ? 'text' : 'textarea', value: post[key] } : null;
        }
        return post.fields.filter(function (field) {
            return 'meta:' + field.id === key;
        })[0] || null;
    }

    var EDIT_ATTRS = { contenteditable: 'true', spellcheck: 'true', draggable: 'false', 'data-wn-le-editing': '' };

    function startEdit(target, x, y) {
        finishEdit(true);

        var el = target.el;
        var edit = {
            el: el,
            host: el,
            wrapped: false,
            binding: bindingOf(el),
            selector: selectorFor(el),
            outer: el.outerHTML,
            inner: el.innerHTML,
            text: plainText(el),
            attrs: {}
        };
        edit.patch = findPatch(edit.selector);
        edit.isTitle = !!edit.binding && edit.binding.key === 'title';
        edit.oneLine = edit.isTitle || ONE_LINE.test(el.tagName);
        edit.isButton = /^(BUTTON|SUMMARY)$/.test(el.tagName);

        if (target.textNode) {
            // Texto ao lado de um ícone: edita só o texto, sem arriscar o ícone.
            edit.host = document.createElement('span');
            edit.wrapped = true;
            target.textNode.parentNode.insertBefore(edit.host, target.textNode);
            edit.host.appendChild(target.textNode);
        }

        var host = edit.host;
        Object.keys(EDIT_ATTRS).forEach(function (name) {
            edit.attrs[name] = host.getAttribute(name);
            host.setAttribute(name, EDIT_ATTRS[name]);
        });

        edit.listeners = {
            blur: function () { finishEdit(true); },
            paste: onPaste,
            drop: cancelEvent,
            input: sync,
            beforeinput: function (event) {
                if (/^format/.test(event.inputType)) {
                    event.preventDefault();
                }
            }
        };
        Object.keys(edit.listeners).forEach(function (type) {
            host.addEventListener(type, edit.listeners[type]);
        });

        state.edit = edit;
        state.hover = null;
        ui.chip.hidden = !edit.patch;

        host.focus({ preventScroll: true });
        placeCaret(host, x, y);
        sync();
    }

    function placeCaret(host, x, y) {
        var range = null;
        if (document.caretPositionFromPoint) {
            var pos = document.caretPositionFromPoint(x, y);
            if (pos && pos.offsetNode) {
                range = document.createRange();
                range.setStart(pos.offsetNode, pos.offset);
                range.collapse(true);
            }
        } else if (document.caretRangeFromPoint) {
            range = document.caretRangeFromPoint(x, y);
        }
        if (!range || !host.contains(range.startContainer)) {
            range = document.createRange();
            range.selectNodeContents(host);
            range.collapse(false);
        }
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
    }

    /** Cola sempre texto simples: a formatação da página mantém-se. */
    function onPaste(event) {
        event.preventDefault();
        var text = (event.clipboardData.getData('text/plain') || '').replace(/\r\n?/g, '\n');
        if (!text) {
            return;
        }
        if (state.edit && !state.edit.oneLine && /\n/.test(text.trim())) {
            document.execCommand('insertHTML', false, escHtml(text.trim()).replace(/\n+/g, '<br>'));
        } else {
            document.execCommand('insertText', false, text.replace(/\s*\n\s*/g, ' '));
        }
        sync();
    }

    function onEditKey(event) {
        // Os atalhos de teclado do tema não devem reagir ao que se escreve.
        event.stopPropagation();
        var edit = state.edit;
        if (event.isComposing) {
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            finishEdit(false);
        } else if (event.key === 'Enter') {
            event.preventDefault();
            if (edit.oneLine && !event.shiftKey) {
                finishEdit(true);
            } else if (!edit.isTitle) {
                document.execCommand('insertLineBreak');
                sync();
            }
        } else if (event.key === ' ' && edit.isButton) {
            // Num <button>, o espaço acionaria o botão em vez de escrever.
            event.preventDefault();
            document.execCommand('insertText', false, ' ');
        } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
            event.preventDefault();
            finishEdit(true);
        }
    }

    /** Termina a edição; com `save`, grava se o texto mudou. */
    function finishEdit(save) {
        var edit = state.edit;
        if (!edit) {
            return;
        }
        state.edit = null;
        ui.chip.hidden = true;

        var host = edit.host;
        Object.keys(edit.listeners).forEach(function (type) {
            host.removeEventListener(type, edit.listeners[type]);
        });
        if (document.activeElement === host) {
            host.blur();
        }
        Object.keys(edit.attrs).forEach(function (name) {
            if (edit.attrs[name] === null) {
                host.removeAttribute(name);
            } else {
                host.setAttribute(name, edit.attrs[name]);
            }
        });

        // O browser mete espaços rígidos e uma quebra final enquanto se escreve.
        if (edit.inner.indexOf('&nbsp;') === -1) {
            var walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
            while (walker.nextNode()) {
                if (walker.currentNode.nodeValue.indexOf(' ') !== -1) {
                    walker.currentNode.nodeValue = walker.currentNode.nodeValue.replace(/ /g, ' ');
                }
            }
        }
        if (!/<br[^>]*>\s*$/i.test(edit.inner)) {
            while (host.lastChild && host.lastChild.nodeName === 'BR') {
                host.lastChild.remove();
            }
        }
        var empty = !/\S/.test(host.textContent);
        if (edit.wrapped) {
            while (host.firstChild) {
                host.parentNode.insertBefore(host.firstChild, host);
            }
            host.remove();
        }
        edit.el.normalize();
        sync();

        if (edit.el.innerHTML === edit.inner) {
            return;
        }
        if (!save || empty) {
            edit.el.innerHTML = edit.inner;
            if (save) {
                toast('O texto não pode ficar vazio. Voltou ao que estava.');
            }
            return;
        }
        edit.html = edit.el.outerHTML;
        edit.newText = plainText(edit.el);
        saveText(edit);
    }

    /** As gravações correm uma de cada vez, pela ordem em que foram feitas. */
    function enqueue(job) {
        state.pending++;
        showStatus();
        var run = state.queue.then(job);
        state.queue = run.catch(function () {}).then(function () {
            state.pending--;
            showStatus();
        });
        return run;
    }

    function saveText(edit) {
        enqueue(function () {
            return savePostField(edit).then(function (saved) {
                return saved || savePatch(edit, edit.html, edit.patch ? edit.patch.scope : 'page').then(function (patch) {
                    var actions = [{ label: 'Anular', run: function () { undoPatch(edit, patch); } }];
                    if (CFG.template && patch.scope !== 'type' && !isOwnContent(edit)) {
                        actions.push({ label: 'Aplicar a todos: ' + CFG.template.label, run: function () { applyToAll(edit, patch); } });
                    }
                    toast('Texto guardado.', 'success', actions);
                });
            });
        }).then(function () {
            setFailed(edit, false);
        }, function (error) {
            setFailed(edit, true);
            toast(error.message, 'error', [{ label: 'Tentar de novo', run: function () { saveText(edit); } }], 15000);
        });
    }

    function setFailed(edit, failed) {
        if (!!edit.failed !== failed) {
            edit.failed = failed;
            state.failed += failed ? 1 : -1;
            showStatus();
        }
    }

    function plainText(el) {
        var copy = el.cloneNode(true);
        Array.prototype.forEach.call(copy.querySelectorAll('br'), function (br) {
            br.replaceWith('\n');
        });
        return copy.textContent.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();
    }

    /** Textos que são dados deste post mudam em cada single: não vão para o modelo. */
    function isOwnContent(edit) {
        var title = norm(CFG.template.title);
        return !!edit.binding || (title.length > 3 && norm(edit.text).indexOf(title) !== -1);
    }

    /** Grava no próprio post quando o texto é mesmo o valor do campo. Devolve false se não for. */
    function savePostField(edit) {
        if (!edit.binding) {
            return Promise.resolve(false);
        }
        return loadPost(edit.binding.id).catch(function () {
            return null;
        }).then(function (post) {
            var field = post && fieldOf(post, edit.binding.key);
            if (!field || !/^(text|textarea|url|email|number)$/.test(field.type) || norm(field.value) !== norm(edit.text)) {
                return false;
            }
            return writeField(edit.binding, edit.newText).then(function () {
                toast('Texto guardado.', 'success', [{
                    label: 'Anular',
                    run: function () {
                        edit.el.innerHTML = edit.inner;
                        enqueue(function () {
                            return writeField(edit.binding, field.value);
                        }).then(function () {
                            toast('Alteração anulada.', 'success');
                        }, showError);
                    }
                }]);
                return true;
            });
        });
    }

    function writeField(binding, value) {
        var changes = {};
        if (binding.key.indexOf('meta:') === 0) {
            changes.meta = {};
            changes.meta[binding.key.slice(5)] = value;
        } else {
            changes[binding.key] = value;
        }
        return savePost(binding.id, changes);
    }

    function savePatch(edit, html, scope) {
        return postAjax({
            action: 'wn_le_save',
            page_path: CFG.pagePath,
            page_url: CFG.pageUrl,
            selector: edit.selector,
            tag: edit.el.tagName.toLowerCase(),
            html: html,
            original_hash: hash(edit.outer),
            scope: scope || 'page'
        }).then(function (data) {
            dropPatch(data.patch.id);
            CFG.patches.push(data.patch);
            return data.patch;
        });
    }

    function deletePatch(id) {
        return postAjax({ action: 'wn_le_delete', id: String(id) }).then(function () {
            dropPatch(id);
        });
    }

    function applyToAll(edit, patch) {
        enqueue(function () {
            return savePatch(edit, edit.html, 'type').then(function () {
                dropPatch(patch.id); // o servidor troca a edição da página pela do modelo
            });
        }).then(function () {
            toast('Aplicado a todos: ' + CFG.template.label + '.', 'success');
        }, showError);
    }

    function undoPatch(edit, patch) {
        edit.el.innerHTML = edit.inner;
        enqueue(function () {
            return edit.patch ? savePatch(edit, edit.outer, edit.patch.scope) : deletePatch(patch.id);
        }).then(function () {
            toast('Alteração anulada.', 'success');
        }, showError);
    }

    function restoreOriginal() {
        var edit = state.edit;
        if (!edit && state.hover && state.hover.add) {
            openPanel(state.hover);
            return;
        }
        if (!edit || !edit.patch) {
            return;
        }
        var forAll = edit.patch.scope === 'type';
        finishEdit(false);
        if (forAll && !window.confirm('Este texto está aplicado a todas as páginas deste tipo. Repor o original em todas?')) {
            return;
        }
        enqueue(function () {
            return deletePatch(edit.patch.id);
        }).then(function () {
            return reload({ message: 'Texto original reposto.' });
        }).catch(showError);
    }

    /* ── Dados dos posts ────────────────────────────────────────────── */

    function loadPost(id, cards) {
        if (!state.posts[id]) {
            state.posts[id] = postAjax({ action: 'wn_le_post_info', post_id: String(id), cards: cards || '[]' }).then(function (data) {
                return data.post;
            });
            state.posts[id].catch(function () {
                delete state.posts[id];
            });
        }
        return state.posts[id];
    }

    function savePost(id, changes, cards) {
        return postAjax({
            action: 'wn_le_save_post',
            post_id: String(id),
            changes: JSON.stringify(changes),
            cards: cards || '[]',
            page_path: CFG.pagePath,
            page_url: CFG.pageUrl
        }).then(function (data) {
            state.posts[id] = Promise.resolve(data.post);
            return data.post;
        });
    }

    /* ── Textos visíveis de um cartão ───────────────────────────────── */

    /** Cada texto do cartão com o elemento que o mostra. */
    function cardTexts(el) {
        var found = [];
        [el].concat(Array.prototype.slice.call(el.getElementsByTagName('*'))).forEach(function (node) {
            if (NEVER.test(node.tagName) || node.ownerSVGElement || !directText(node).length || found.some(function (other) { return other.el.contains(node); })) {
                return;
            }
            found.push({ el: node, text: plainText(node) });
        });
        return found;
    }

    /**
     * Os textos dos cartões da mesma lista: com eles o servidor descobre em que campos
     * estão guardados, mesmo que o tema não os declare.
     */
    function cardsOf(list, first) {
        var seen = {};
        var items = (first ? [first] : []).concat(list.items);
        return JSON.stringify(items.filter(function (item) {
            return !seen[item.id] && (seen[item.id] = true);
        }).slice(0, 12).map(function (item) {
            return {
                id: item.id,
                texts: cardTexts(item.el).filter(function (one) {
                    return !one.el.hasAttribute('data-wn-le-was');
                }).slice(0, 12).map(function (one) { return one.text.slice(0, 1000); })
            };
        }));
    }

    /** O texto do cartão mostra este valor? Igual a text_matches() no servidor. */
    function textMatches(value, text) {
        var holder = document.createElement('template');
        holder.innerHTML = String(value || '').replace(/<(br|\/p|\/li|\/h\d|\/div)\b[^>]*>/gi, ' $&');
        value = norm(holder.content.textContent);
        text = norm(text);
        var part = text.replace(/\W*\.{3}\W*$/, '');
        return !!value && (value === text || (part.length >= 20 && value.indexOf(part) !== -1));
    }

    /** Textos próprios do cartão que não estão em nenhum campo: editam-se só nesta página. */
    function pageTexts(item, post) {
        var known = [post.title, post.excerpt, post.content];
        post.fields.forEach(function (field) {
            known.push(typeof field.value === 'string' ? (field.options && field.options[field.value]) || field.value : '');
        });
        (CFG.rendered || []).forEach(function (other) { known.push(other.title); });
        var others = {};
        item.list.items.forEach(function (other) {
            if (other.id !== item.id) {
                cardTexts(other.el).forEach(function (one) { others[norm(one.text)] = true; });
            }
        });
        return cardTexts(item.el).filter(function (one) {
            var text = norm(one.text);
            var simple = !one.el.children.length || one.el.querySelectorAll('*').length === one.el.querySelectorAll('br').length;
            return simple && isVisible(one.el) && text.length > 1 && !/^\W*\d{1,3}\W*$/.test(text) && !others[text] &&
                !known.some(function (value) { return textMatches(value, one.text); });
        });
    }

    /** Grava ou, se ficar vazio, repõe o texto do tema num cartão. */
    function savePageText(one, value) {
        var el = one.el;
        var selector = selectorFor(el);
        var mark = el.getAttribute('data-wn-le-was') || RT.textHash(el);
        // Se a lista mudou de ordem, a edição anterior deste texto tem outra posição.
        var old = CFG.patches.filter(function (patch) {
            return RT.cardMark(patch.html) === mark || (patch.selector === selector && patch.scope !== 'type');
        });
        return eachInTurn(old, function (patch) {
            return patch.selector === selector && value.trim() ? null : deletePatch(patch.id);
        }).then(function () {
            if (!value.trim()) {
                return null;
            }
            var copy = el.cloneNode(false);
            copy.setAttribute('data-wn-le-was', mark);
            copy.innerHTML = escHtml(value.trim()).replace(/\r?\n/g, '<br>');
            return savePatch({ el: el, selector: selector, outer: el.outerHTML }, copy.outerHTML, 'page');
        });
    }

    /* ── Janela de item ─────────────────────────────────────────────── */

    function loadTerm(params) {
        return postAjax(Object.assign({ action: 'wn_le_term_info' }, params)).then(function (data) {
            return Object.assign(data.term, { isTerm: true, isNew: !data.term.id, canPublish: true });
        });
    }

    function saveTerm(post, changes, cards) {
        return postAjax({
            action: 'wn_le_save_term',
            term_id: String(post.id || ''),
            taxonomy: post.taxonomy,
            changes: JSON.stringify(changes),
            cards: cards || '[]',
            page_path: CFG.pagePath,
            page_url: CFG.pageUrl
        });
    }

    function openCreate(list) {
        var cards = cardsOf(list);
        if (isTax(list.type)) {
            openModal('Novo: ' + typeLabel(list.type), loadTerm({ taxonomy: list.type.slice(4), cards: cards }), null, cards);
            return;
        }
        openModal('Novo item', postAjax({ action: 'wn_le_type_info', post_type: list.type, cards: cards }).then(function (data) {
            var type = data.type;
            return { isNew: true, slug: type.slug, canPublish: type.canPublish, supports: type.supports, fields: type.fields, blocks: type.blocks, title: '', excerpt: '', content: '', thumbnail: null };
        }), null, cards);
    }

    function typeLabel(type) {
        return CFG.postTypes.filter(function (t) { return t.slug === type; }).map(function (t) { return t.label; })[0] || 'item';
    }

    function openItem(item) {
        var cards = cardsOf(item.list, item);
        if (isTax(item.list.type)) {
            openModal('Editar: ' + typeLabel(item.list.type), loadTerm({ term_id: String(item.id), cards: cards }), item, cards);
            return;
        }
        delete state.posts[item.id]; // valores sempre frescos
        openModal('Editar item', loadPost(item.id, cards), item, cards);
    }

    /** Textos deste cartão alterados só nesta página (versões antigas): tapariam os valores do post. */
    function patchesInside(el) {
        return CFG.patches.filter(function (patch) {
            var node = patch.scope !== 'type' && query(patch.selector);
            return node && el.contains(node) && !(RT && (RT.imagePatch(patch.html) || RT.cardMark(patch.html)));
        });
    }

    function openModal(title, loading, item, cards) {
        finishEdit(true);

        var modal = { changes: {}, saving: false, masks: item ? patchesInside(item.el) : [] };
        state.modal = modal;
        state.hover = item || state.hover;

        var box = make('div', { 'class': 'wn-le-box', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wn-le-box-title', tabindex: '-1' });
        var head = box.appendChild(make('header'));
        head.appendChild(make('h2', { id: 'wn-le-box-title' }, title));
        var close = head.appendChild(make('button', { type: 'button', 'class': 'wn-le-x', 'aria-label': 'Fechar' }));
        close.innerHTML = ICON.close;
        var body = box.appendChild(make('div', { 'class': 'wn-le-body' }));
        body.appendChild(make('p', { 'class': 'wn-le-note' }, 'A carregar…'));
        var foot = box.appendChild(make('footer'));
        var cancel = foot.appendChild(make('button', { type: 'button', 'class': 'wn-le-btn' }, 'Cancelar'));
        var save = foot.appendChild(make('button', { type: 'button', 'class': 'wn-le-btn is-primary', disabled: '' }, 'Guardar'));

        ui.modal.innerHTML = '';
        ui.modal.appendChild(box);
        ui.modal.hidden = false;
        box.focus({ preventScroll: true });
        sync();

        close.addEventListener('click', closeModal);
        cancel.addEventListener('click', closeModal);
        save.addEventListener('click', submit);
        modal.submit = submit;

        loading.then(function (post) {
            if (state.modal !== modal) {
                return;
            }
            modal.post = post;
            post.pageTexts = RT && item && !modal.masks.length ? pageTexts(item, post) : [];
            body.innerHTML = '';
            if (modal.masks.length) {
                body.appendChild(make('p', { 'class': 'wn-le-note is-warning' }, 'Este cartão tem alterações antigas feitas só nesta página. Ao guardar, são substituídas pelos dados abaixo.'));
            }
            if (post.isNew && !post.canPublish) {
                body.appendChild(make('p', { 'class': 'wn-le-note' }, 'O item fica como rascunho até alguém o publicar.'));
            }
            renderFields(body, post, function (key, value) {
                modal.changes[key] = value;
                save.disabled = modal.saving;
            });
            if (!post.isNew) {
                renderItemLinks(body, post, modal);
            }
            var first = body.querySelector('input:not([type=checkbox]), textarea');
            if (first) {
                first.focus({ preventScroll: true });
            }
        }).catch(function (error) {
            if (state.modal === modal) {
                body.innerHTML = '';
                body.appendChild(make('p', { 'class': 'wn-le-note is-warning' }, error.message));
            }
        });

        function submit() {
            var post = modal.post;
            if (!post || modal.saving || !Object.keys(modal.changes).length) {
                return;
            }
            var changes = {};
            var texts = [];
            Object.keys(modal.changes).forEach(function (key) {
                if (key.indexOf('page:') === 0) {
                    texts.push({ one: post.pageTexts[+key.slice(5)], value: modal.changes[key] });
                } else if (key.indexOf('meta:') === 0) {
                    changes.meta = changes.meta || {};
                    changes.meta[key.slice(5)] = modal.changes[key];
                } else {
                    changes[key] = modal.changes[key];
                }
            });
            if (post.supports.title && !String('title' in changes ? changes.title : post.title).trim()) {
                showError(new Error(post.isTerm ? 'Escreva um nome.' : 'Escreva um título.'));
                return;
            }

            modal.saving = true;
            save.disabled = true;
            save.textContent = 'A guardar…';

            (post.isNew ? create(post, changes) : update(post, changes, texts)).then(reload).catch(function (error) {
                modal.saving = false;
                save.disabled = false;
                save.textContent = 'Guardar';
                showError(error);
            });
        }

        function create(post, changes) {
            if (post.isTerm) {
                return saveTerm(post, changes, cards).then(function (data) {
                    return { created: data.term.id, isTerm: true, message: 'Item criado.' };
                });
            }
            return postAjax({
                action: 'wn_le_create_post',
                post_type: post.slug,
                status: 'publish',
                changes: JSON.stringify(changes),
                cards: cards,
                page_path: CFG.pagePath,
                page_url: CFG.pageUrl
            }).then(function (data) {
                var published = data.post.status === 'publish';
                return {
                    created: published ? data.post.id : 0,
                    message: data.warning || (published ? 'Item criado.' : 'Item criado como rascunho.')
                };
            });
        }

        function update(post, changes, texts) {
            var saving = !Object.keys(changes).length ? Promise.resolve()
                : (post.isTerm ? saveTerm(post, changes, cards) : savePost(post.id, changes, cards));
            return saving.then(function () {
                return eachInTurn(texts, function (text) { return savePageText(text.one, text.value); });
            }).then(function () {
                return modal.masks.reduce(function (chain, patch) {
                    return chain.then(function () {
                        return findPatch(patch.selector) ? deletePatch(patch.id) : null;
                    });
                }, Promise.resolve());
            }).then(function () {
                return { message: 'Item guardado.' };
            });
        }
    }

    function closeModal() {
        var modal = state.modal;
        if (!modal || modal.saving) {
            return;
        }
        if (Object.keys(modal.changes).length && !window.confirm('Descartar o que escreveu?')) {
            return;
        }
        state.modal = null;
        ui.modal.hidden = true;
        ui.modal.innerHTML = '';
        sync();
    }

    function renderItemLinks(body, post, modal) {
        var row = body.appendChild(make('div', { 'class': 'wn-le-links' }));
        if (post.editLink) {
            row.appendChild(make('a', { href: post.editLink, target: '_blank', rel: 'noopener' }, 'Abrir no painel do WordPress ↗'));
        }
        // Apagar o post desta página deixaria o cliente num erro 404.
        if (!post.canDelete || (!post.isTerm && isCurrentPost(post.id))) {
            return;
        }
        var trash = row.appendChild(make('button', { type: 'button' }, 'Mover para o lixo'));
        trash.addEventListener('click', function () {
            if (modal.saving || !window.confirm('Mover "' + post.title + '" para o lixo? Pode recuperá-lo no painel do WordPress.')) {
                return;
            }
            modal.saving = true;
            postAjax({ action: 'wn_le_trash_post', post_id: String(post.id), page_path: CFG.pagePath, page_url: CFG.pageUrl })
                .then(function () {
                    return reload({ message: 'Item movido para o lixo.' });
                })
                .catch(function (error) {
                    modal.saving = false;
                    showError(error);
                });
        });
    }

    function renderFields(body, post, set) {
        var fields = [];
        if (post.supports.title) {
            fields.push({ key: 'title', name: post.isTerm ? 'Nome' : 'Título', type: 'text', value: post.title });
        }
        if (post.supports.excerpt) {
            fields.push({ key: 'excerpt', name: post.isTerm ? 'Descrição' : 'Resumo', type: 'textarea', value: post.excerpt });
        }
        if (post.supports.thumbnail) {
            fields.push({ key: 'thumbnail', name: 'Imagem destacada', type: 'single_image', value: post.thumbnail });
        }
        if (post.supports.content) {
            fields.push({ key: 'content', name: 'Conteúdo', type: 'wysiwyg', value: post.content, blocks: post.blocks });
        }
        post.fields.forEach(function (field) {
            fields.push({ key: 'meta:' + field.id, name: field.name || field.id, type: field.type, value: field.value, options: field.options });
        });

        (post.pageTexts || []).forEach(function (one, index) {
            fields.push({ key: 'page:' + index, name: 'Texto do cartão', type: 'textarea', value: one.text, note: 'Não encontrei o campo deste texto no item: a alteração fica só nesta página. Vazio volta ao texto do tema.' });
        });

        fields.forEach(function (field, index) {
            var id = 'wn-le-f' + index;
            var wrap = body.appendChild(make('div', { 'class': 'wn-le-field', 'data-key': field.key }));
            wrap.appendChild(make('label', { 'for': id, id: id + '-label' }, field.name));
            var control = wrap.appendChild(fieldControl(field, post, function (value) {
                set(field.key, value);
            }));
            control.setAttribute('id', id);
            if (!control.matches('input, textarea, select')) {
                (control.querySelector('[contenteditable]') || control).setAttribute('aria-labelledby', id + '-label');
            }
            if (field.note) {
                wrap.appendChild(make('p', { 'class': 'wn-le-note is-hint' }, field.note));
            }
        });

        if (!fields.length) {
            body.appendChild(make('p', { 'class': 'wn-le-note' }, 'Este conteúdo não tem campos que se possam editar aqui.'));
        }
    }

    function fieldControl(field, post, onChange) {
        var control;
        switch (field.type) {
            case 'checkbox':
                control = make('input', { type: 'checkbox', 'class': 'wn-le-switch', role: 'switch' });
                control.checked = !!field.value;
                control.addEventListener('change', function () {
                    onChange(control.checked ? 1 : 0);
                });
                return control;
            case 'select':
                control = make('select', { 'class': 'wn-le-input' });
                control.appendChild(make('option', { value: '' }, '—'));
                Object.keys(field.options || {}).forEach(function (key) {
                    control.appendChild(make('option', { value: key }, field.options[key]));
                });
                control.value = field.value || '';
                control.addEventListener('change', function () {
                    onChange(control.value);
                });
                return control;
            case 'single_image':
                return imagesControl(field.value ? [field.value] : [], false, function (images) {
                    onChange(images.length ? images[0].id : 0);
                });
            case 'image_advanced':
                return imagesControl(field.value || [], true, function (images) {
                    onChange(images.map(function (image) { return image.id; }));
                });
            case 'wysiwyg':
                return richControl(field.value || '', post, onChange, field.blocks);
            case 'textarea':
                control = make('textarea', { 'class': 'wn-le-input', rows: '3' });
                break;
            default:
                control = make('input', { 'class': 'wn-le-input', type: /^(number|email|url)$/.test(field.type) ? field.type : 'text' });
                if (field.type === 'number') {
                    control.step = 'any';
                }
        }
        control.value = field.value || '';
        control.addEventListener('input', function () {
            onChange(control.value);
        });
        return control;
    }

    function imagesControl(images, multiple, onChange) {
        var wrap = make('div', { 'class': 'wn-le-images', role: 'group' });
        var canPick = CFG.canMedia && window.wp && window.wp.media;

        function pick() {
            var frame = window.wp.media({
                title: multiple ? 'Adicionar imagens' : 'Escolher imagem',
                library: { type: 'image' },
                button: { text: multiple ? 'Adicionar' : 'Usar esta imagem' },
                multiple: multiple ? 'add' : false
            });
            frame.on('select', function () {
                var chosen = frame.state().get('selection').toJSON().map(function (att) {
                    var size = att.sizes && (att.sizes.medium || att.sizes.full);
                    return { id: att.id, url: size ? size.url : att.url, alt: att.alt || '' };
                });
                images = multiple ? images.concat(chosen) : chosen.slice(0, 1);
                paint();
                onChange(images);
            });
            frame.open();
        }

        function paint() {
            wrap.innerHTML = '';
            images.forEach(function (image, index) {
                var cell = wrap.appendChild(make('div', { 'class': 'wn-le-image' }));
                var main = cell.appendChild(make('button', { type: 'button', 'aria-label': multiple ? 'Imagem ' + (index + 1) : 'Trocar imagem' }));
                main.appendChild(make('img', { src: image.url, alt: image.alt || '' }));
                if (!multiple && canPick) {
                    main.addEventListener('click', pick);
                } else {
                    main.disabled = true;
                }
                var remove = cell.appendChild(make('button', { type: 'button', 'class': 'wn-le-image-x', 'aria-label': 'Remover imagem', title: 'Remover' }));
                remove.innerHTML = ICON.close;
                remove.addEventListener('click', function () {
                    images = images.filter(function (other) { return other !== image; });
                    paint();
                    onChange(images);
                });
            });
            if (canPick && (multiple || !images.length)) {
                var add = wrap.appendChild(make('button', { type: 'button', 'class': 'wn-le-image-add', 'aria-label': multiple ? 'Adicionar imagens' : 'Escolher imagem' }));
                add.innerHTML = ICON.plus;
                add.addEventListener('click', pick);
            } else if (!canPick && !images.length) {
                wrap.appendChild(make('p', { 'class': 'wn-le-note' }, 'A sua conta não pode enviar imagens.'));
            }
        }

        paint();
        return wrap;
    }

    /* ── Texto com formatação (conteúdo do post e campos wysiwyg) ───── */

    var RICH_KEEP = /^(P|BR|STRONG|EM|U|S|A|UL|OL|LI|H[2-6]|BLOCKQUOTE)$/;
    var RICH_RENAME = { B: 'STRONG', I: 'EM', DIV: 'P', STRIKE: 'S', DEL: 'S', H1: 'H2' };
    var RICH_BLOCK = 'p, ul, ol, blockquote, h2, h3, h4, h5, h6';

    /** Só tags de texto, sem estilos nem classes. */
    function cleanRich(html) {
        var tpl = document.createElement('template');
        tpl.innerHTML = html;
        (function walk(parent) {
            Array.prototype.slice.call(parent.childNodes).forEach(function (node) {
                if (node.nodeType === 3) {
                    return;
                }
                if (node.nodeType !== 1 || /^(SCRIPT|STYLE|TEMPLATE|IFRAME|OBJECT|EMBED|META|LINK|TITLE)$/.test(node.tagName)) {
                    node.remove();
                    return;
                }
                walk(node);
                var tag = RICH_RENAME[node.tagName] || node.tagName;
                if (/^(P|H[2-6])$/.test(tag) && node.querySelector(RICH_BLOCK)) {
                    tag = '';
                }
                var next = RICH_KEEP.test(tag) ? document.createElement(tag) : document.createDocumentFragment();
                if (tag === 'A') {
                    ['href', 'target', 'rel'].forEach(function (name) {
                        var value = node.getAttribute(name);
                        if (value && !/^\s*javascript:/i.test(value)) {
                            next.setAttribute(name, value);
                        }
                    });
                }
                while (node.firstChild) {
                    next.appendChild(node.firstChild);
                }
                node.replaceWith(next);
            });
        })(tpl.content);
        return tpl.innerHTML.trim();
    }

    /** Texto solto passa a parágrafos; parágrafos vazios e quebras entre blocos saem. */
    function wrapLoose(root) {
        var loose = null;
        Array.prototype.slice.call(root.childNodes).forEach(function (node) {
            if (node.nodeType === 1 && node.matches(RICH_BLOCK)) {
                loose = null;
                if (!/\S/.test(node.textContent)) {
                    node.remove();
                }
            } else if (!loose && (node.nodeName === 'BR' || !/\S/.test(node.textContent))) {
                node.remove();
            } else {
                if (!loose) {
                    loose = document.createElement('p');
                    root.insertBefore(loose, node);
                }
                loose.appendChild(node);
            }
        });
    }

    /* O editor de blocos guarda cada bloco entre comentários <!-- wp:… -->. */
    var SIMPLE_BLOCK = /<!--\s*\/?wp:(?:paragraph|heading|list|list-item|quote)(?:\s+(\{[^}]*\}))?\s*-->\n?/g;

    /** Tira os comentários dos blocos de texto simples; os outros blocos ficam e são detetados a seguir. */
    function fromBlocks(html) {
        return html.replace(SIMPLE_BLOCK, function (comment, attrs) {
            return !attrs || /^\{\s*("(level|ordered)"\s*:\s*(\d+|true|false)\s*,?\s*)*\}$/.test(attrs) ? '' : comment;
        }).replace(/\sclass="wp-block-(heading|list|quote)"/g, '');
    }

    /** Volta a escrever os blocos, para o conteúdo abrir normalmente no editor do WordPress. */
    function toBlocks(root) {
        function block(name, attrs, inner) {
            return '<!-- wp:' + name + (attrs ? ' ' + attrs : '') + ' -->\n' + inner + '\n<!-- /wp:' + name + ' -->';
        }
        return Array.prototype.map.call(root.children, function (node) {
            var tag = node.tagName.toLowerCase();
            if (tag === 'p') {
                return block('paragraph', '', '<p>' + node.innerHTML + '</p>');
            }
            if (tag === 'blockquote') {
                wrapLoose(node);
                return block('quote', '', '<blockquote class="wp-block-quote">' + toBlocks(node) + '</blockquote>');
            }
            if (tag === 'ul' || tag === 'ol') {
                return block('list', tag === 'ol' ? '{"ordered":true}' : '', '<' + tag + ' class="wp-block-list">' +
                    Array.prototype.filter.call(node.children, function (li) {
                        return li.tagName === 'LI';
                    }).map(function (li) {
                        var text = '';
                        var nested = document.createElement('div');
                        Array.prototype.slice.call(li.childNodes).forEach(function (child) {
                            if (/^(UL|OL)$/.test(child.nodeName)) {
                                nested.appendChild(child);
                            } else {
                                text += child.nodeName === 'P' ? child.innerHTML : (child.nodeType === 3 ? escHtml(child.nodeValue) : child.outerHTML);
                            }
                        });
                        return block('list-item', '', '<li>' + text.trim() + toBlocks(nested) + '</li>');
                    }).join('\n') + '</' + tag + '>');
            }
            return block('heading', tag === 'h2' ? '' : '{"level":' + tag.charAt(1) + '}', '<' + tag + ' class="wp-block-heading">' + node.innerHTML + '</' + tag + '>');
        }).join('\n\n');
    }

    var RICH_ICON = {
        link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.300l-1 1M14 10a4 4 0 0 0-5.700 0l-3 3A4 4 0 0 0 11 18.700l1-1"/>',
        insertUnorderedList: '<path d="M9 6h11M9 12h11M9 18h11M4.500 6h.01M4.500 12h.01M4.500 18h.01"/>',
        insertOrderedList: '<path d="M10 6h10M10 12h10M10 18h10M4 5l1.500-1v5M4 14.500c.5-1 2.500-1 2.500.4 0 1-2.500 2.100-2.500 3.100h2.700"/>'
    };

    /**
     * Editor simples: estilo do parágrafo, negrito, itálico, ligação e listas.
     * `useBlocks` grava no formato do editor de blocos.
     */
    function richControl(value, post, onChange, useBlocks) {
        var hadBlocks = /<!--\s*wp:/.test(value);
        useBlocks = hadBlocks || (useBlocks && !/\S/.test(value));
        var html = hadBlocks ? fromBlocks(value) : value;

        // Imagens, tabelas, shortcodes ou estilos perder-se-iam num editor simples.
        if (/<(img|iframe|figure|table|video|audio|div|form|h1|pre|code|script|style|hr)\b|\sclass=|\sstyle=|<!--|\[[a-z][\w-]*[^\]]*\]/i.test(html)) {
            var note = make('p', { 'class': 'wn-le-note' }, 'Este texto tem imagens ou formatação especial. ');
            if (post.editLink) {
                note.appendChild(make('a', { href: post.editLink, target: '_blank', rel: 'noopener' }, 'Edite-o no painel do WordPress ↗'));
            }
            return note;
        }

        var wrap = make('div', { 'class': 'wn-le-rich' });
        var tools = wrap.appendChild(make('div', { 'class': 'wn-le-rich-tools', role: 'toolbar', 'aria-label': 'Formatação' }));
        var linkRow = wrap.appendChild(make('div', { 'class': 'wn-le-rich-link', hidden: '' }));
        var box = wrap.appendChild(make('div', { 'class': 'wn-le-rich-box', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', 'data-placeholder': 'Escreva aqui…' }));
        var range = null;
        var buttons = {};

        box.innerHTML = /<(p|ul|ol|h[2-6]|blockquote)\b/i.test(html)
            ? cleanRich(html)
            : html.split(/\n\s*\n/).map(function (part) {
                return part.trim() ? '<p>' + cleanRich(part.trim().replace(/\n/g, '<br>')) + '</p>' : '';
            }).join('');

        function read() {
            var tpl = document.createElement('template');
            tpl.innerHTML = cleanRich(box.innerHTML).replace(/&nbsp;/g, ' ');
            wrapLoose(tpl.content);
            return useBlocks ? toBlocks(tpl.content) : tpl.innerHTML;
        }

        function emit() {
            box.classList.toggle('is-empty', !/\S/.test(box.textContent) && !box.querySelector('li'));
            onChange(read());
            refresh();
        }

        function remember() {
            var sel = window.getSelection();
            if (sel.rangeCount && box.contains(sel.anchorNode)) {
                range = sel.getRangeAt(0).cloneRange();
            }
        }

        /** Devolve o cursor ao texto: a lista e o campo da ligação tiram-lhe o foco. */
        function restore() {
            var saved = range; // o foco pode mudar a seleção antes de a repormos
            box.focus({ preventScroll: true });
            range = saved;
            if (range) {
                var sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(range);
            }
        }

        function run(command, argument) {
            restore();
            document.execCommand(command, false, argument);
            remember();
            emit();
        }

        function closestTag(selector) {
            var node = range && range.startContainer;
            node = node && (node.nodeType === 1 ? node : node.parentElement);
            node = node && node.closest(selector);
            return node && box.contains(node) && node !== box ? node : null;
        }

        function refresh() {
            var heading = closestTag('h2, h3, h4, h5, h6, blockquote');
            var tag = heading ? heading.tagName.toLowerCase() : 'p';
            style.value = /^h[4-6]$/.test(tag) ? 'h3' : tag;
            ['bold', 'italic', 'insertUnorderedList', 'insertOrderedList'].forEach(function (command) {
                buttons[command].setAttribute('aria-pressed', document.activeElement === box && document.queryCommandState(command) ? 'true' : 'false');
            });
            buttons.link.setAttribute('aria-pressed', closestTag('a') ? 'true' : 'false');
        }

        var style = tools.appendChild(make('select', { 'aria-label': 'Estilo do texto' }));
        [['p', 'Parágrafo'], ['h2', 'Título'], ['h3', 'Subtítulo'], ['blockquote', 'Citação']].forEach(function (option) {
            style.appendChild(make('option', { value: option[0] }, option[1]));
        });
        style.addEventListener('change', function () {
            var tag = style.value;
            restore();
            // Numa citação, o formatBlock só muda o interior: primeiro sai-se dela.
            var quote = closestTag('blockquote');
            if (quote) {
                var first = quote.firstChild;
                if (!quote.querySelector(RICH_BLOCK)) {
                    first = document.createElement('p');
                    while (quote.firstChild) {
                        first.appendChild(quote.firstChild);
                    }
                    quote.replaceWith(first);
                } else {
                    quote.replaceWith.apply(quote, Array.prototype.slice.call(quote.childNodes));
                }
                range = document.createRange();
                range.selectNodeContents(first);
                range.collapse(false);
                restore();
            }
            run('formatBlock', '<' + tag + '>');
        });

        [['bold', 'Negrito (Ctrl+B)', '<b>B</b>'], ['italic', 'Itálico (Ctrl+I)', '<i>I</i>'], ['link', 'Ligação'], ['insertUnorderedList', 'Lista'], ['insertOrderedList', 'Lista numerada']].forEach(function (t) {
            var button = tools.appendChild(make('button', { type: 'button', title: t[1], 'aria-label': t[1], 'aria-pressed': 'false' }));
            button.innerHTML = t[2] || '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + RICH_ICON[t[0]] + '</svg>';
            button.addEventListener('mousedown', cancelEvent);
            button.addEventListener('click', function () {
                if (t[0] === 'link') {
                    openLink();
                } else {
                    run(t[0]);
                }
            });
            buttons[t[0]] = button;
        });

        var url = linkRow.appendChild(make('input', { 'class': 'wn-le-input', type: 'text', inputmode: 'url', placeholder: 'https://…', 'aria-label': 'Endereço da ligação' }));
        var apply = linkRow.appendChild(make('button', { type: 'button', 'class': 'wn-le-btn' }, 'Aplicar'));
        var unlink = linkRow.appendChild(make('button', { type: 'button', 'class': 'wn-le-btn' }, 'Remover'));

        function openLink() {
            var link = closestTag('a');
            if (!linkRow.hidden) {
                linkRow.hidden = true;
                restore();
                return;
            }
            if (!link && (!range || range.collapsed)) {
                toast('Selecione primeiro o texto da ligação.');
                restore();
                return;
            }
            if (link) {
                range = document.createRange();
                range.selectNodeContents(link);
            }
            url.value = link ? link.getAttribute('href') || '' : '';
            unlink.hidden = !link;
            linkRow.hidden = false;
            url.focus();
        }

        function applyLink() {
            var href = cleanHref(url.value);
            linkRow.hidden = true;
            run(href ? 'createLink' : 'unlink', href);
        }
        apply.addEventListener('click', applyLink);
        unlink.addEventListener('click', function () {
            linkRow.hidden = true;
            run('unlink');
        });
        url.addEventListener('keydown', function (event) {
            if (event.key === 'Enter') {
                event.preventDefault();
                applyLink();
            }
        });

        box.addEventListener('focus', function () {
            document.execCommand('defaultParagraphSeparator', false, 'p');
        });
        ['keyup', 'mouseup'].forEach(function (type) {
            box.addEventListener(type, function () {
                remember();
                refresh();
            });
        });
        box.addEventListener('input', function () {
            // Primeira letra num campo vazio: fica logo dentro de um parágrafo.
            if (box.firstChild && box.firstChild.nodeType === 3) {
                document.execCommand('formatBlock', false, '<p>');
            }
            remember();
            emit();
        });
        box.addEventListener('paste', function (event) {
            event.preventDefault();
            var pasted = event.clipboardData.getData('text/html');
            var text = event.clipboardData.getData('text/plain') || '';
            document.execCommand('insertHTML', false, pasted ? cleanRich(pasted) : escHtml(text).replace(/\r?\n/g, '<br>'));
        });
        box.classList.toggle('is-empty', !/\S/.test(box.textContent));
        return wrap;
    }

    /* ── Teclado e arranque ─────────────────────────────────────────── */

    function onKeyDown(event) {
        if (event.target && event.target.closest && event.target.closest('.media-modal')) {
            return;
        }
        if (state.edit) {
            onEditKey(event);
            return;
        }
        if (state.modal) {
            if (event.key === 'Escape') {
                // Com a Biblioteca de Média aberta por cima, o Esc é dela.
                if (!mediaOpen()) {
                    event.preventDefault();
                    closeModal();
                }
            } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                state.modal.submit();
            } else if (event.key === 'Tab') {
                trapTab(event);
            }
            return;
        }
        if (state.panel && event.key === 'Escape' && !mediaOpen()) {
            event.preventDefault();
            closePanel();
            return;
        }
        if (event.altKey && !event.ctrlKey && !event.metaKey && event.code === 'KeyE') {
            event.preventDefault();
            toggleMode();
        } else if (event.key === 'Escape' && state.active && !mediaOpen()) {
            event.preventDefault();
            exitMode();
        }
    }

    function mediaOpen() {
        return Array.prototype.some.call(document.querySelectorAll('.media-modal'), isVisible);
    }

    function trapTab(event) {
        var nodes = Array.prototype.filter.call(ui.modal.querySelectorAll('button, input, select, textarea, a[href], [contenteditable]'), function (node) {
            return !node.disabled && node.offsetParent !== null;
        });
        var first = nodes[0];
        var last = nodes[nodes.length - 1];
        var current = document.activeElement;
        var outside = nodes.indexOf(current) === -1;
        if (event.shiftKey ? (outside || current === first) : (outside || current === last)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
        }
    }

    function bind() {
        ui.toggle.addEventListener('click', toggleMode);
        ui.chip.addEventListener('mousedown', cancelEvent);
        ui.chip.firstChild.addEventListener('click', restoreOriginal);
        ui.modal.addEventListener('mousedown', function (event) {
            if (event.target === ui.modal) {
                event.preventDefault();
                closeModal();
            }
        });

        document.addEventListener('pointermove', onPointerMove, true);
        document.addEventListener('pointerdown', onPressCapture, true);
        document.addEventListener('mousedown', onPressCapture, true);
        document.addEventListener('click', onClickCapture, true);
        document.addEventListener('auxclick', blockWhileActive, true);
        document.addEventListener('submit', blockWhileActive, true);
        document.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('keyup', function (event) {
            if (state.edit && state.edit.isButton && event.key === ' ') {
                event.preventDefault();
            }
        }, true);
        document.documentElement.addEventListener('mouseleave', function () {
            if (state.active && !state.modal && !state.panel) {
                state.hover = null;
                sync();
            }
        });
        window.addEventListener('scroll', sync, true);
        window.addEventListener('resize', sync);
        window.addEventListener('beforeunload', function (event) {
            if (state.leaving) {
                return;
            }
            finishEdit(true);
            commitPanel();
            if (state.pending || state.failed || (state.modal && Object.keys(state.modal.changes).length)) {
                event.preventDefault();
                event.returnValue = '';
            }
        });
    }

    function boot() {
        // A barra do WordPress só existe para quem tem sessão: no fim do <body> não
        // altera a posição dos outros elementos, usada para encontrar cada edição.
        var bar = document.getElementById('wpadminbar');
        if (bar && bar.parentNode === document.body && bar.nextElementSibling) {
            document.body.appendChild(bar);
        }
        buildUI();
        bind();
        resume();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
