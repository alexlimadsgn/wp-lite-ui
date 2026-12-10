/**
 * Soul UI — Painel
 * Abas da coluna lateral e "Personalizar painel" (seções visíveis e ordem).
 */
(function () {
    'use strict';

    // Delegação no documento: funciona também depois de uma navegação PJAX.
    document.addEventListener('click', function (e) {
        // Abas (Atividade / Comentários / Agendados)
        var tab = e.target.closest('[data-dx-tabs] [data-tab]');
        if (tab) {
            var box = tab.closest('[data-dx-tabs]');
            box.querySelectorAll('[data-tab]').forEach(function (t) {
                t.classList.toggle('is-on', t === tab);
            });
            box.querySelectorAll('[data-panel]').forEach(function (p) {
                p.hidden = p.getAttribute('data-panel') !== tab.getAttribute('data-tab');
            });
            return;
        }

        var panel = document.getElementById('dx-customize');
        if (!panel) return;

        if (e.target.closest('.dx-customize-btn')) {
            panel.hidden = !panel.hidden;
            e.target.closest('.dx-customize-btn').setAttribute('aria-expanded', panel.hidden ? 'false' : 'true');
            return;
        }

        if (e.target.closest('.dx-customize-cancel')) {
            window.location.reload();
            return;
        }

        var move = e.target.closest('.dx-move');
        if (move) {
            var li = move.closest('li');
            if (move.getAttribute('data-dir') === '-1' && li.previousElementSibling) {
                li.parentNode.insertBefore(li, li.previousElementSibling);
            } else if (move.getAttribute('data-dir') === '1' && li.nextElementSibling) {
                li.parentNode.insertBefore(li.nextElementSibling, li);
            }
            return;
        }

        var save = e.target.closest('.dx-customize-save');
        var wrap = document.getElementById('wn-dashboard-wrap');
        if (save && wrap) {
            var sections = [];
            panel.querySelectorAll('li[data-key]').forEach(function (row) {
                sections.push({ key: row.getAttribute('data-key'), on: row.querySelector('input').checked });
            });

            var body = new FormData();
            body.append('action', 'wn_dashboard_prefs');
            body.append('nonce', wrap.getAttribute('data-nonce'));
            body.append('sections', JSON.stringify(sections));

            save.disabled = true;
            fetch(wrap.getAttribute('data-ajax-url'), { method: 'POST', body: body, credentials: 'same-origin' })
                .then(function () { window.location.reload(); })
                .catch(function () { save.disabled = false; });
        }
    });
})();
