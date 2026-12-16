/**
 * WP Lite UI — Live Editor runtime.
 *
 * Reaplica as edições guardadas para todos os visitantes. É carregado apenas
 * quando a página atual tem edições e corre no rodapé, depois de o conteúdo
 * estar no DOM (evita substituir elementos a meio da análise do HTML).
 */
(function () {
    'use strict';

    var data = window.WN_LE_PATCHES;
    if (!data || !Array.isArray(data.patches) || !data.patches.length) {
        return;
    }

    // A barra do WordPress só existe para quem tem sessão. No fim do <body> não muda a
    // contagem dos elementos: os seletores encontram o mesmo que para os visitantes.
    var bar = document.getElementById('wpadminbar');
    if (bar && bar.parentNode === document.body && bar.nextElementSibling) {
        document.body.appendChild(bar);
    }

    var pending = data.patches.slice();
    var applied = [];
    var originals = []; // texto do tema antes de cada edição: permite reconhecer o cartão

    /** FNV-1a: usado só como reserva quando o seletor deixa de encontrar o elemento. */
    function hash(str) {
        var h = 0x811c9dc5;
        for (var i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        return h.toString(16);
    }

    function find(patch) {
        var el = null;

        if (patch.selector) {
            try {
                el = document.querySelector(patch.selector);
            } catch (e) {
                el = null;
            }
        }

        // Edição de modelo (todos os singles): só substitui um elemento cujo HTML
        // original seja idêntico ao do single onde foi feita. Se for diferente,
        // o bloco contém dados próprios deste post e fica intacto.
        if (patch.s) {
            return el && patch.h && hash(el.outerHTML) === patch.h ? el : null;
        }

        if (el) {
            return el;
        }

        if (patch.tag && patch.h) {
            var list = document.getElementsByTagName(patch.tag);
            for (var i = 0; i < list.length; i++) {
                if (hash(list[i].outerHTML) === patch.h) {
                    return list[i];
                }
            }
        }

        return null;
    }

    function apply(patch, el) {
        if (!el || !el.parentNode) {
            return false;
        }

        var template = document.createElement('template');
        template.innerHTML = patch.html || '';

        var parent = el.parentNode;
        var frag   = template.content;

        if (frag.firstElementChild) {
            originals.push({ el: frag.firstElementChild, text: el.textContent });
        }

        while (frag.firstChild) {
            parent.insertBefore(frag.firstChild, el);
        }

        parent.removeChild(el);
        return true;
    }

    function run() {
        if (!pending.length) {
            return;
        }

        // Aplica pela ordem em que as edições foram criadas: cada seletor foi
        // calculado no editor com as edições anteriores já aplicadas.
        var rest = [];
        for (var i = 0; i < pending.length; i++) {
            var patch = pending[i];
            var el    = find(patch);

            if (el && apply(patch, el)) {
                applied.push(patch);
            } else {
                rest.push(patch);
            }
        }
        pending.length = 0;
        Array.prototype.push.apply(pending, rest);
    }

    run();

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', run);
    }

    window.addEventListener('load', run);

    // API mínima usada pelo editor (pré-visualizações e reaplicação).
    window.WN_LE_RUNTIME = {
        find: find,
        hash: hash,
        run: run,
        applied: applied,
        originals: originals,
        pending: pending
    };
})();
