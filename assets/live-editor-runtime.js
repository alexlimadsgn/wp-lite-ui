/**
 * WP Lite UI — Live Editor runtime.
 *
 * Reaplica as edições guardadas para todos os visitantes. É carregado apenas
 * quando a página atual tem edições (ou para quem pode editar) e corre no rodapé, depois de o conteúdo
 * estar no DOM (evita substituir elementos a meio da análise do HTML).
 */
(function () {
    'use strict';

    var data = window.WN_LE_PATCHES;
    var all = data && Array.isArray(data.patches) ? data.patches : [];

    // A barra do WordPress só existe para quem tem sessão. No fim do <body> não muda a
    // contagem dos elementos: os seletores encontram o mesmo que para os visitantes.
    var bar = document.getElementById('wpadminbar');
    if (all.length && bar && bar.parentNode === document.body && bar.nextElementSibling) {
        document.body.appendChild(bar);
    }

    // As imagens ficam para o fim: um texto à volta delas pode substituir o elemento.
    all.forEach(function (patch) {
        patch.image = imagePatch(patch.html);
    });
    var pending = all.filter(function (patch) {
        return !patch.image;
    }).concat(all.filter(function (patch) {
        return patch.image;
    }));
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

    /* ── Imagens ────────────────────────────────────────────────────── */

    /** Uma troca de imagem é guardada como <img data-wn-le-image="img|bg" data-from="…" src="…">. */
    function imagePatch(html) {
        if (!/^\s*<img[^>]*\sdata-wn-le-image=/i.test(html || '')) {
            return null;
        }
        var template = document.createElement('template');
        template.innerHTML = html;
        var img = template.content.querySelector('img');
        return {
            bg: img.getAttribute('data-wn-le-image') === 'bg',
            from: img.getAttribute('data-from') || '',
            url: img.getAttribute('src') || '',
            alt: img.getAttribute('alt') || ''
        };
    }

    var LAZY_SRC = ['data-src', 'data-lazy-src', 'data-original'];
    var LAZY_BG = ['data-bg', 'data-background', 'data-background-image', 'data-lazy-background'];
    var CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/g;

    /** Endereços da imagem de um elemento, sem os provisórios (data:) do carregamento diferido. */
    function sources(el, bg) {
        var list = (bg ? LAZY_BG : LAZY_SRC.concat('src')).map(function (name) {
            return (el.getAttribute(name) || '').replace(/^\s*url\(\s*["']?|["']?\s*\)\s*$/g, '');
        });
        if (bg) {
            window.getComputedStyle(el).backgroundImage.replace(CSS_URL, function (match, a, b, c) {
                list.push(a || b || c);
            });
        }
        return list.filter(function (url) {
            return url && !/^(data:|about:)/i.test(url);
        });
    }

    /** Nome do ficheiro, igual para todos os tamanhos e formatos da mesma imagem. */
    function imageName(url) {
        var name = String(url).split(/[?#]/)[0].split('/').pop();
        try {
            name = decodeURIComponent(name);
        } catch (e) { /* fica como está */ }
        return name.toLowerCase().replace(/(\.(jpe?g|png|gif|webp|avif|svg))+$/, '').replace(/-(scaled|\d+x\d+)$/, '');
    }

    /** Nomes da imagem original do tema, mesmo que já tenha sido trocada. */
    function names(el, bg) {
        var from = el.getAttribute('data-wn-le-from');
        return from ? [from] : sources(el, bg).map(imageName).filter(Boolean);
    }

    function findImage(patch) {
        var image = patch.image;
        var el = null;
        try {
            el = document.querySelector(patch.selector);
        } catch (e) { /* seletor inválido */ }
        var same = function (node) {
            return !!image.from && names(node, image.bg).indexOf(image.from) !== -1;
        };
        if (patch.s) {
            return el && (image.bg || el.tagName === 'IMG') && same(el) ? el : null;
        }
        // O fundo pode ter outro ficheiro no telemóvel: aí basta a posição.
        if (image.bg) {
            return el;
        }
        if (el && el.tagName === 'IMG' && (!image.from || !names(el).length || same(el))) {
            return el;
        }
        // A página mudou: procura a mesma imagem noutro sítio, se não houver dúvida.
        var others = Array.prototype.filter.call(document.images, same);
        return others.length === 1 ? others[0] : null;
    }

    /** Troca a imagem sem substituir o elemento. Devolve uma função que repõe o que estava. */
    function swapImage(el, image) {
        var undo = [];

        function set(node, name, value) {
            var old = node.getAttribute(name);
            undo.unshift(function () {
                if (old === null) {
                    node.removeAttribute(name);
                } else {
                    node.setAttribute(name, old);
                }
            });
            if (value === null) {
                node.removeAttribute(name);
            } else {
                node.setAttribute(name, value);
            }
        }

        function setExisting(list, value) {
            list.forEach(function (name) {
                if (el.hasAttribute(name)) {
                    set(el, name, /^\s*url\(/.test(el.getAttribute(name)) ? 'url(' + value + ')' : value);
                }
            });
        }

        var current = sources(el, image.bg).map(imageName);
        var css = window.getComputedStyle(el);
        set(el, 'style', el.getAttribute('style') || '');

        if (image.bg) {
            // Mantém os gradientes que o tema põe por cima da imagem.
            var done = false;
            var fresh = 'url("' + encodeURI(decodeSafe(image.url)).replace(/"/g, '%22') + '")';
            var value = css.backgroundImage.replace(CSS_URL, function (match, a, b, c) {
                if (done || /^data:/i.test(a || b || c || '')) {
                    return match;
                }
                done = true;
                return fresh;
            });
            el.style.setProperty('background-image', done ? value : fresh, 'important');
            setExisting(LAZY_BG, image.url);
        } else {
            if (css.objectFit === 'fill') {
                // Uma imagem com outras proporções é cortada em vez de deformada.
                el.style.objectFit = 'cover';
            }
            var picture = el.parentElement && el.parentElement.tagName === 'PICTURE' ? el.parentElement : null;
            Array.prototype.forEach.call(picture ? picture.querySelectorAll('source') : [], function (source) {
                set(source, 'srcset', null);
                set(source, 'data-srcset', null);
                set(source, 'data-lazy-srcset', null);
            });
            ['srcset', 'sizes', 'data-srcset', 'data-lazy-srcset', 'data-sizes', 'data-lazy-sizes'].forEach(function (name) {
                set(el, name, null);
            });
            setExisting(LAZY_SRC, image.url);
            set(el, 'src', image.url);
            set(el, 'alt', image.alt);
            // Link que amplia a própria imagem.
            var link = el.closest('a[href]');
            if (link && /\.(jpe?g|png|gif|webp|avif)$/i.test(link.pathname) && current.indexOf(imageName(link.href)) !== -1) {
                set(link, 'href', image.url);
            }
        }
        if (image.from) {
            set(el, 'data-wn-le-from', image.from);
        }

        return function () {
            undo.forEach(function (step) {
                step();
            });
            if (el.getAttribute('style') === '') {
                el.removeAttribute('style');
            }
        };
    }

    function decodeSafe(url) {
        try {
            return decodeURI(url);
        } catch (e) {
            return url;
        }
    }

    /** Texto de um cartão editado só nesta página: a marca diz que texto do tema substitui. */
    function cardMark(html) {
        var m = /^\s*<[^>]*\sdata-wn-le-was="([0-9a-f]+)"/.exec(html || '');
        return m ? m[1] : '';
    }

    function textHash(el) {
        return hash(el.textContent.replace(/\s+/g, ' ').trim());
    }

    /** Segue o texto original: se a lista mudar de ordem, não passa para outro item. */
    function findCard(patch, mark) {
        var el = null;
        try {
            el = document.querySelector(patch.selector);
        } catch (e) { /* seletor inválido */ }
        if (el && textHash(el) === mark) {
            return el;
        }
        var same = Array.prototype.filter.call(patch.tag ? document.getElementsByTagName(patch.tag) : [], function (node) {
            return textHash(node) === mark;
        });
        return same.length === 1 ? same[0] : null;
    }

    function find(patch) {
        if (patch.image) {
            return findImage(patch);
        }
        var mark = cardMark(patch.html);
        if (mark) {
            return findCard(patch, mark);
        }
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
        if (patch.image) {
            swapImage(el, patch.image);
            return true;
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
        sources: sources,
        names: names,
        imagePatch: imagePatch,
        cardMark: cardMark,
        textHash: textHash,
        swapImage: swapImage,
        run: run,
        applied: applied,
        originals: originals,
        pending: pending
    };
})();
