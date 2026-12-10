/**
 * Soul UI — Snackbars
 * Converte os avisos do WordPress (.notice, .updated, .error) em toasts no
 * canto inferior direito, com X para fechar. Sucesso/info somem sozinhos;
 * erros e alertas ficam até serem fechados. API pública: window.wnToast(msg, type).
 */
(function () {
    'use strict';

    var ICONS = {
        success: '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/>',
        error: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
        warning: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
        info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>'
    };
    var MAX = 4;
    var DURATION = 6000;

    function svg(paths, size) {
        return '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
    }

    function stack() {
        var el = document.getElementById('wn-toasts');
        if (!el) {
            el = document.createElement('div');
            el.id = 'wn-toasts';
            el.setAttribute('aria-live', 'polite');
            document.body.appendChild(el);
        }
        return el;
    }

    function close(t) {
        if (!t || t.classList.contains('is-out')) return;
        clearTimeout(t._timer);
        t.classList.add('is-out');
        if (t._onClose) t._onClose();
        setTimeout(function () { t.remove(); }, 220);
    }

    function arm(t) {
        if (!t._auto) return;
        clearTimeout(t._timer);
        t._timer = setTimeout(function () { close(t); }, t._remaining);
        t._start = Date.now();
    }

    /**
     * @param {string|Node} content  texto ou nó (links como "Desfazer" são preservados)
     * @param {string} type          success | error | warning | info
     * @param {object} opts          { onClose: fn, persist: bool }
     */
    function toast(content, type, opts) {
        opts = opts || {};
        type = ICONS[type] ? type : 'info';
        var box = stack();
        var t = document.createElement('div');
        t.className = 'wn-toast is-' + type;
        t.setAttribute('role', type === 'error' ? 'alert' : 'status');
        t.innerHTML = '<span class="wn-toast-icon">' + svg(ICONS[type], 18) + '</span><div class="wn-toast-body"></div>' +
            '<button type="button" class="wn-toast-close" aria-label="Fechar">' + svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', 14) + '</button>';
        var body = t.querySelector('.wn-toast-body');
        if (typeof content === 'string') body.textContent = content; else body.appendChild(content);

        t._onClose = opts.onClose;
        t._auto = !opts.persist && (type === 'success' || type === 'info');
        t._remaining = opts.duration || DURATION;
        t.querySelector('.wn-toast-close').addEventListener('click', function () { close(t); });
        t.addEventListener('mouseenter', function () {
            if (!t._auto) return;
            clearTimeout(t._timer);
            t._remaining -= Date.now() - t._start;
        });
        t.addEventListener('mouseleave', function () { arm(t); });

        box.appendChild(t);
        while (box.children.length > MAX) close(box.firstElementChild);
        requestAnimationFrame(function () { t.classList.add('is-in'); });
        arm(t);
        return t;
    }

    function typeOf(n) {
        var c = n.classList;
        if (c.contains('notice-error') || c.contains('error')) return 'error';
        if (c.contains('notice-warning')) return 'warning';
        if (c.contains('notice-success') || c.contains('updated')) return 'success';
        return 'info';
    }

    // Avisos que fazem parte do layout (inline, dentro de formulários/modais, ou com campos) ficam onde estão.
    var SKIP = '.inline, .notice-alt, .hidden, .hide-if-js, [hidden], .below-h2.wn-keep, .update-message, #message.wn-keep, .wn-no-toast';
    function eligible(n) {
        if (n._wnToasted || n.matches(SKIP)) return false;
        if (n.closest('.media-modal, .theme-overlay, #TB_window, .plugin-card, #wn-toasts, form, .ga-wrap')) return false;
        if (n.querySelector('input:not([type=hidden]), select, textarea, form')) return false;
        // Só avisos realmente visíveis (ex.: .hide-if-js fica oculto quando há JS).
        if (n.style.display === 'none' || window.getComputedStyle(n).display === 'none') return false;
        if (!n.textContent.trim()) return false;
        return true;
    }

    function convert(root) {
        var scope = root && root.querySelectorAll ? root : document;
        var list = scope.querySelectorAll('#wpbody-content .notice, #wpbody-content div.updated, #wpbody-content div.error');
        Array.prototype.forEach.call(list, function (n) {
            if (!eligible(n)) return;
            n._wnToasted = true;
            // Evita duplicar o mesmo aviso (ex.: conteúdo recarregado via PJAX).
            var key = n.textContent.replace(/\s+/g, ' ').trim();
            var dup = Array.prototype.some.call(stack().children, function (t) { return t._key === key && !t.classList.contains('is-out'); });
            n.classList.add('wn-toasted');
            if (dup) return;
            var frag = document.createElement('div');
            frag.className = 'wn-toast-text';
            Array.prototype.forEach.call(n.childNodes, function (c) {
                if (c.nodeType === 1 && c.classList.contains('notice-dismiss')) return;
                frag.appendChild(c.cloneNode(true));
            });
            var dismiss = n.querySelector('.notice-dismiss');
            var t = toast(frag, typeOf(n), {
                // Fecha também o aviso original (avisos "dismissible" persistentes gravam a escolha via AJAX).
                onClose: function () { if (dismiss) dismiss.click(); }
            });
            t._key = key;
        });
    }

    window.wnToast = toast;

    function init() { convert(document); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
    // WP move avisos para depois do h1 e re-adiciona o botão de fechar no load.
    window.addEventListener('load', init);
    document.addEventListener('wp-pjax-loaded', init);
    if (window.jQuery) window.jQuery(document).on('wp-pjax-loaded wp-updates-notice-added', init);

    if (window.MutationObserver) {
        var pending = false;
        new MutationObserver(function () {
            if (pending) return;
            pending = true;
            setTimeout(function () { pending = false; init(); }, 60);
        }).observe(document.getElementById('wpbody-content') || document.body, { childList: true, subtree: true });
    }
})();
