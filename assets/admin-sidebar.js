/**
 * WP Notion UI — JS  v2.0
 * Matches the reference wp-dashboard-clone design.
 * Sidebar collapse syncs --wn-w so adminbar + content track the real width.
 */
(function () {
    'use strict';

    var cfg = window.wpNotionUI || {};
    var W_FULL = parseInt(cfg.wFull || 200, 10);
    var W_SM = parseInt(cfg.wCollapsed || 56, 10);

    // ── Boot ─────────────────────────────────────────────────────────────────

    function initIcons() {
        if (window.lucide) {
            lucide.createIcons();
        }
    }

    document.addEventListener('DOMContentLoaded', function () {
        initIcons();
        restoreState();
        setupToggleButtons();
        setupThemeSelector();
        setupSearch();
        setupFlyouts();
        setupModuleRail();
        tidyListTables();
        setupScreenOptions();
        placeHeaderTabs();
        document.addEventListener('wp-pjax-loaded', placeHeaderTabs);
        document.addEventListener('wp-pjax-loaded', tidyListTables);
        document.addEventListener('wp-pjax-loaded', setupScreenOptions);
        setupMobileLayout();
        setupThemeFilterDrawer();
        setupTablePaginationControls();

        // Libera as transições CSS e mostra a interface após tudo estável


        requestAnimationFrame(function () {
            document.documentElement.classList.remove('wn-render');
            document.documentElement.classList.add('wn-ready');
        });
    });





    // Garante que os ícones sejam renderizados se a página for restaurada do cache (bfcache)
    window.addEventListener('pageshow', function (e) {
        // Tela restaurada da memória do navegador (botão voltar): recarrega para não mostrar conteúdo antigo
        if (e.persisted) { window.location.reload(); return; }
        initIcons();
        document.documentElement.classList.remove('wn-render');
        document.documentElement.classList.add('wn-ready');
    });

    // Sincroniza os ícones em transições de página dinâmicas via PJAX
    document.addEventListener('wp-pjax-loaded', function () {
        initIcons();
        setupTablePaginationControls();
    });

    if (window.jQuery) {
        window.jQuery(document).on('wp-pjax-loaded', function () {
            initIcons();
            setupTablePaginationControls();
        });
    }

    // Garante a restauração dos ícones quando a aba/janela recuperar o foco
    window.addEventListener('focus', function () {
        initIcons();
    });



    // ── Mobile Layout ─────────────────────────────────────────────────────────

    function setupMobileLayout() {
        var overlay = document.createElement('div');
        overlay.className = 'wn-overlay';
        document.body.appendChild(overlay);

        overlay.addEventListener('click', function () {
            document.body.classList.remove('wn-mobile-open');
        });

        // Handle resize
        window.addEventListener('resize', function () {
            if (window.innerWidth > 960) {
                document.body.classList.remove('wn-mobile-open');
            }
        });
    }

    // ── Flyout Dynamic Positioning ─────────────────────────────────────────────
    //
    // O flyout usa position:fixed, por isso sai do fluxo do .wn-group e o
    // :hover CSS perde-se assim que o cursor passa do item para o submenu.
    // Solução: gerir abertura/fecho via JS com um timer de debounce.

    function setupFlyouts() {
        var groups = document.querySelectorAll('.wn-group.has-children');
        var openGroup = null; // grupo atualmente com flyout aberto

        function closeFlyoutNow(group) {
            if (!group) return;
            var flyout = group.querySelector('.wn-flyout');
            if (flyout) {
                flyout.classList.remove('wn-flyout-open');
            }
            if (openGroup === group) {
                openGroup = null;
            }
        }

        groups.forEach(function (group) {
            var flyout = group.querySelector('.wn-flyout');
            if (!flyout) return;

            group._openTimer = null;
            group._closeTimer = null;

            group.addEventListener('mouseenter', function () {
                // Cancela o fecho deste grupo se o rato voltar a entrar
                if (group._closeTimer) {
                    clearTimeout(group._closeTimer);
                    group._closeTimer = null;
                }

                if (openGroup === group) return;

                // Cancela abertura pendente anterior
                if (group._openTimer) {
                    clearTimeout(group._openTimer);
                }

                // Agenda a abertura (150ms)
                group._openTimer = setTimeout(function () {
                    if (openGroup && openGroup !== group) {
                        closeFlyoutNow(openGroup);
                    }

                    // Posicionamento vertical
                    var rect = group.getBoundingClientRect();
                    var top = rect.top - 2;
                    var fH = flyout.offsetHeight;

                    if (top + fH > window.innerHeight) { top = window.innerHeight - fH - 10; }
                    if (top < 10) top = 10;

                    flyout.style.setProperty('--wn-flyout-top', top + 'px');
                    flyout.classList.add('wn-flyout-open');
                    openGroup = group;
                    group._openTimer = null;
                }, 150);
            });

            group.addEventListener('mouseleave', function () {
                // Cancela abertura se sair antes de abrir
                if (group._openTimer) {
                    clearTimeout(group._openTimer);
                    group._openTimer = null;
                }

                // Agenda o fecho deste grupo especificamente
                if (openGroup === group) {
                    if (group._closeTimer) { clearTimeout(group._closeTimer); }
                    group._closeTimer = setTimeout(function () {
                        closeFlyoutNow(group);
                        group._closeTimer = null;
                    }, 250);
                }
            });

            flyout.addEventListener('mouseenter', function () {
                if (group._closeTimer) {
                    clearTimeout(group._closeTimer);
                    group._closeTimer = null;
                }
            });

            flyout.addEventListener('mouseleave', function () {
                if (openGroup === group) {
                    if (group._closeTimer) { clearTimeout(group._closeTimer); }
                    group._closeTimer = setTimeout(function () {
                        closeFlyoutNow(group);
                        group._closeTimer = null;
                    }, 250);
                }
            });
        });
    }

    // ── Menu em duas colunas: coluna de módulos + painel ──────────────────────

    function setCollapsed(collapsed) {
        document.documentElement.classList.toggle('wn-collapsed', collapsed);
        document.body.classList.toggle('wn-collapsed', collapsed);
        syncWidth(collapsed);
        try { localStorage.setItem('wn-collapsed', collapsed ? '1' : '0'); } catch (e) { /* sem storage */ }
    }

    function showModule(key) {
        var sidebar = document.getElementById('wn-sidebar');
        if (!sidebar || !key) return;
        sidebar.querySelectorAll('.wn-panel').forEach(function (panel) {
            panel.classList.toggle('is-active', panel.getAttribute('data-module') === key);
        });
        sidebar.querySelectorAll('.wn-rail-btn[data-module]').forEach(function (btn) {
            btn.classList.toggle('is-active', btn.getAttribute('data-module') === key);
        });
    }

    // Módulo da página atual: o painel que contém o item ativo
    function syncPageModule() {
        var sidebar = document.getElementById('wn-sidebar');
        if (!sidebar) return;
        var active = sidebar.querySelector('.wn-sx-item.is-active');
        var panel = active ? active.closest('.wn-panel') : null;
        var key = panel ? panel.getAttribute('data-module') : sidebar.getAttribute('data-active-module');
        var onDashboard = /\/wp-admin\/(index\.php)?$/.test(location.pathname);
        try {
            if (active && key) {
                sessionStorage.setItem('wn-last-module', key);
            } else if (!active && !onDashboard) {
                // Nenhum item corresponde a esta tela: mantém o último módulo usado, em vez de cair no Painel.
                var last = sessionStorage.getItem('wn-last-module');
                if (last && sidebar.querySelector('.wn-panel[data-module="' + last + '"]')) key = last;
            }
        } catch (e) {}
        if (!key) return;
        sidebar.setAttribute('data-active-module', key);
        showModule(key);

        var crumb = document.querySelector('#wn-adminbar .wn-bar-module');
        var title = sidebar.querySelector('.wn-panel[data-module="' + key + '"] .wn-panel-title');
        if (crumb) crumb.textContent = title ? title.textContent : '';
    }

    function setupModuleRail() {
        var sidebar = document.getElementById('wn-sidebar');
        if (!sidebar || !sidebar.querySelector('.wn-rail')) return;

        sidebar.addEventListener('click', function (e) {
            var btn = e.target.closest('.wn-rail-btn[data-module]');
            if (btn) {
                showModule(btn.getAttribute('data-module'));
                if (window.innerWidth > 960 && document.documentElement.classList.contains('wn-collapsed')) {
                    setCollapsed(false);
                }
                return;
            }
            if (e.target.closest('.wn-panel-collapse')) {
                setCollapsed(true);
            }
        });

        syncPageModule();
        document.addEventListener('wp-pjax-loaded', syncPageModule);
    }

    // ── Abas logo abaixo do título (ex.: Menus) vão para o topo, ao lado do botão ──

    function placeHeaderTabs() {
        placeThemeSearch();
        var wrap = document.querySelector('#wpbody-content > .wrap');
        if (!wrap) return;
        var action = wrap.querySelector(':scope > .page-title-action');
        var end = wrap.querySelector(':scope > .wp-header-end');
        if (!action || !end) return;
        // Só abas que vêm logo depois do fim do cabeçalho (sem conteúdo entre eles).
        var next = end.nextElementSibling;
        while (next && (next.tagName === 'SCRIPT' || next.classList.contains('notice') || next.classList.contains('wn-toasted'))) next = next.nextElementSibling;
        if (!next || !next.classList.contains('nav-tab-wrapper') || next.classList.contains('wn-head-tabs')) return;
        next.classList.add('wn-head-tabs');
        var actions = wrap.querySelectorAll(':scope > .page-title-action');
        var last = actions[actions.length - 1];
        last.parentNode.insertBefore(next, last.nextSibling);
    }

    // Temas: a busca (criada pelo theme.js) vai para o topo, ao lado de "Adicionar tema".
    function placeThemeSearch(tries) {
        var form = document.querySelector('.themes-php .wrap > .search-form.search-themes');
        if (!form || form.classList.contains('wn-head-search')) return;
        var input = form.querySelector('input');
        if (!input) {
            if ((tries || 0) < 20) setTimeout(function () { placeThemeSearch((tries || 0) + 1); }, 100);
            return;
        }
        var label = form.querySelector('label');
        if (label) {
            if (!input.placeholder) input.placeholder = label.textContent.trim();
            label.classList.add('screen-reader-text');
        }
        form.classList.add('wn-head-search');
        var actions = form.parentNode.querySelectorAll(':scope > .page-title-action');
        if (actions.length) {
            var last = actions[actions.length - 1];
            last.parentNode.insertBefore(form, last.nextSibling);
        }
    }

    // ── Tabelas: contadores das abas de status sem parênteses ("(12)" → "12") ──

    function tidyListTables() {
        document.querySelectorAll('.subsubsub .count').forEach(function (el) {
            el.textContent = el.textContent.replace(/[()]/g, '').trim();
        });
    }

    // ── Opções de ecrã do WordPress num botão "Exibir" junto da tabela ─────────
    // O painel nativo (#screen-meta) fica oculto pelo Soul UI; o formulário dele
    // (#adv-settings) é levado para um menu suspenso na barra da tabela.

    function setupScreenOptions() {
        var form = document.getElementById('adv-settings');
        var tablenav = document.querySelector('.tablenav.top');
        if (!form || !tablenav || !document.querySelector('table.wp-list-table')) return;
        if (document.querySelector('.wn-view-opts')) return;

        var wrap = document.createElement('div');
        wrap.className = 'wn-view-opts';
        wrap.innerHTML =
            '<button type="button" class="button wn-view-btn" aria-haspopup="true" aria-expanded="false">' +
                '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/></svg>' +
                'Exibir' +
            '</button>' +
            '<div class="wn-view-pop" hidden></div>';
        wrap.querySelector('.wn-view-pop').appendChild(form);
        // Ao lado da pesquisa (onde há espaço); sem pesquisa, no fim da barra da tabela.
        var searchBox = document.querySelector('p.search-box');
        if (searchBox) {
            searchBox.appendChild(wrap);
        } else {
            var clear = tablenav.querySelector('br.clear');
            tablenav.insertBefore(wrap, clear || null);
        }

        var btn = wrap.querySelector('.wn-view-btn');
        var pop = wrap.querySelector('.wn-view-pop');

        function close() { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
        btn.addEventListener('click', function (e) {
            e.stopPropagation();
            pop.hidden = !pop.hidden;
            btn.setAttribute('aria-expanded', pop.hidden ? 'false' : 'true');
        });
        document.addEventListener('click', function (e) { if (!wrap.contains(e.target)) close(); });
        document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });

        // Colunas: mostra/oculta na hora e guarda (mesma chamada do WordPress, "hidden-columns").
        // Define o estado pelo checkbox, então não conflita com o handler nativo, se existir.
        form.addEventListener('change', function (e) {
            var box = e.target;
            if (!box.classList || !box.classList.contains('hide-column-tog')) return;
            document.querySelectorAll('.column-' + box.value).forEach(function (cell) {
                cell.style.display = box.checked ? '' : 'none';
            });

            var hidden = Array.prototype.filter.call(form.querySelectorAll('.hide-column-tog'), function (b) {
                return !b.checked;
            }).map(function (b) { return b.value; }).join(',');
            var nonce = document.getElementById('screenoptionnonce');
            var page = window.pagenow || cfg.screenId || '';
            if (!nonce || !page) return;

            var body = new FormData();
            body.append('action', 'hidden-columns');
            body.append('hidden', hidden);
            body.append('screenoptionnonce', nonce.value);
            body.append('page', page);
            fetch(cfg.ajaxUrl || 'admin-ajax.php', { method: 'POST', body: body, credentials: 'same-origin' })
                .catch(function () { /* a coluna já mudou na tela; só não ficou guardada */ });
        });
    }

    // ── Width sync ────────────────────────────────────────────────────────────

    function syncWidth(collapsed) {
        document.documentElement.style.setProperty(
            '--wn-w',
            (collapsed ? W_SM : W_FULL) + 'px'
        );
    }

    // ── Restore persisted collapse state ──────────────────────────────────────

    function restoreState() {
        var collapsed = localStorage.getItem('wn-collapsed') === '1';
        if (collapsed) {
            document.documentElement.classList.add('wn-collapsed');
            document.body.classList.add('wn-collapsed');
        }
        syncWidth(collapsed);
    }

    // ── Toggle buttons (sidebar collapse btn + topbar hamburger) ─────────────

    function setupToggleButtons() {
        // Both buttons do the same thing
        ['wn-bar-toggle'].forEach(function (id) {
            var btn = document.getElementById(id);
            if (!btn) return;
            btn.addEventListener('click', function () {
                // If mobile breakpoint, toggle mobile-open instead of collapse state
                if (window.innerWidth <= 960) {
                    document.body.classList.toggle('wn-mobile-open');
                    return;
                }

                var collapsed = document.documentElement.classList.toggle('wn-collapsed');
                // Ensure body also has the class for any legacy CSS
                document.body.classList.toggle('wn-collapsed', collapsed);

                syncWidth(collapsed);
                localStorage.setItem('wn-collapsed', collapsed ? '1' : '0');
            });
        });
    }

    // ── Theme Selector Dropdown & Switcher ────────────────────────────────────

    function setupThemeSelector() {
        var themeGroup = document.querySelector('.wn-bar-theme-group');
        if (!themeGroup) return;

        var trigger = themeGroup.querySelector('.wn-theme-trigger');
        var dropdown = themeGroup.querySelector('.wn-bar-theme-dropdown');

        if (trigger && dropdown) {
            trigger.addEventListener('click', function (e) {
                e.stopPropagation();
                var isOpen = dropdown.classList.toggle('wn-theme-open');
                trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
            });

            document.addEventListener('click', function (e) {
                if (!themeGroup.contains(e.target)) {
                    dropdown.classList.remove('wn-theme-open');
                    trigger.setAttribute('aria-expanded', 'false');
                }
            });
        }

        var applyCustom = themeGroup.querySelector('.wn-theme-custom-apply');
        if (applyCustom) {
            applyCustom.addEventListener('click', function (e) {
                e.preventDefault();
                applyCustom.disabled = true;

                var formData = new FormData();
                formData.append('action', 'wn_save_custom_colors');
                formData.append('bg', themeGroup.querySelector('[name="wn_custom_bg"]').value);
                formData.append('accent', themeGroup.querySelector('[name="wn_custom_accent"]').value);
                formData.append('nonce', themeGroup.getAttribute('data-nonce') || (cfg && cfg.nonce ? cfg.nonce : ''));

                fetch(themeGroup.getAttribute('data-ajax-url') || (cfg && cfg.ajaxUrl ? cfg.ajaxUrl : 'admin-ajax.php'), {
                    method: 'POST',
                    body: formData,
                    credentials: 'same-origin'
                })
                .then(function () { window.location.reload(); })
                .catch(function () { applyCustom.disabled = false; });
            });
        }

        var buttons = themeGroup.querySelectorAll('.wn-theme-palette-btn');
        buttons.forEach(function (btn) {
            btn.addEventListener('click', function (e) {
                e.preventDefault();
                var scheme = btn.getAttribute('data-scheme');
                if (!scheme) return;

                buttons.forEach(function (b) { b.classList.remove('is-active'); });
                btn.classList.add('is-active');

                // Os campos de "Personalizado" passam a mostrar as 2 cores do esquema escolhido
                var bgInput = themeGroup.querySelector('[name="wn_custom_bg"]');
                var accInput = themeGroup.querySelector('[name="wn_custom_accent"]');
                if (bgInput && btn.getAttribute('data-bg')) bgInput.value = btn.getAttribute('data-bg');
                if (accInput && btn.getAttribute('data-accent')) accInput.value = btn.getAttribute('data-accent');
                var customBox = themeGroup.querySelector('.wn-theme-custom');
                if (customBox) customBox.classList.remove('is-active');

                // Exibe o loader progressivo no topo da tela
                var loader = document.getElementById('wn-pjax-loader');
                if (loader) {
                    loader.style.opacity = '1';
                    loader.style.width = '70%';
                }

                var ajaxUrl = themeGroup.getAttribute('data-ajax-url') || (cfg && cfg.ajaxUrl ? cfg.ajaxUrl : 'admin-ajax.php');
                var nonce = themeGroup.getAttribute('data-nonce') || (cfg && cfg.nonce ? cfg.nonce : '');

                var formData = new FormData();
                formData.append('action', 'wn_set_admin_color');
                formData.append('scheme', scheme);
                formData.append('nonce', nonce);

                fetch(ajaxUrl, {
                    method: 'POST',
                    body: formData,
                    credentials: 'same-origin'
                })
                .then(function (res) { return res.json(); })
                .then(function (data) {
                    if (data && data.success) {
                        window.location.reload();
                    } else {
                        window.location.reload();
                    }
                })
                .catch(function () {
                    window.location.reload();
                });
            });
        });
    }


    // ── Search (⌘K or bar input) ──────────────────────────────────────────────

    function setupSearch() {
        // Topbar search trigger / pill
        var searchTrigger = document.getElementById('wn-search-trigger-pill');
        if (searchTrigger) {
            searchTrigger.addEventListener('click', function (e) {
                e.preventDefault();
                openSearchModal();
            });
        }

        var barInput = document.querySelector('#wn-adminbar .wn-bar-search input');

        document.addEventListener('keydown', function (e) {
            if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
                e.preventDefault();
                if (barInput) { barInput.focus(); return; }
                openSearchModal();
            }
            if (e.key === 'Escape') closeSearchModal();
        });

        if (barInput) {
            barInput.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') {
                    var q = barInput.value.trim();
                    if (q) openSearchModal(q);
                }
            });
        }
    }


    // ── Pesquisa geral (Ctrl K), no estilo Command do shadcn ──────────────────

    var ICON_SEARCH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>';

    // Itens do menu (todos os módulos), com o caminho Módulo › Grupo
    function navItems() {
        var out = [];
        document.querySelectorAll('#wn-sidebar .wn-panel').forEach(function (panel) {
            var module = (panel.querySelector('.wn-panel-title') || {}).textContent || '';
            var key = panel.getAttribute('data-module');
            var railBtn = document.querySelector('#wn-sidebar .wn-rail-btn[data-module="' + key + '"] svg');
            var icon = railBtn ? railBtn.outerHTML : '';
            panel.querySelectorAll('.wn-sx-group').forEach(function (group) {
                var label = group.querySelector('.wn-sx-label-text');
                var groupName = label ? label.textContent.trim() : '';
                group.querySelectorAll('.wn-sx-item').forEach(function (a) {
                    var text = (a.querySelector('.wn-sx-text') || a).textContent.trim();
                    if (!text || !a.href) return;
                    out.push({
                        title: text,
                        meta: [module.trim(), groupName].filter(Boolean).join(' › '),
                        url: a.href,
                        iconHtml: icon,
                        haystack: (text + ' ' + groupName + ' ' + module).toLowerCase()
                    });
                });
            });
        });
        return out;
    }

    function quickActions() {
        var base = cfg.adminUrl || '/wp-admin/';
        var site = document.querySelector('#wn-adminbar .wn-bar-view-site');
        var actions = [
            { title: 'Novo artigo', meta: 'Conteúdo', url: base + 'post-new.php', icon: 'square-pen' },
            { title: 'Nova página', meta: 'Conteúdo', url: base + 'post-new.php?post_type=page', icon: 'file-plus' },
            { title: 'Enviar mídia', meta: 'Multimédia', url: base + 'media-new.php', icon: 'upload' },
            { title: 'Painel', meta: 'Início', url: base, icon: 'layout-dashboard' }
        ];
        if (site) actions.push({ title: 'Ver site', meta: site.textContent.trim(), url: site.href, icon: 'external-link', external: true });
        // Só mostra ações cujo destino existe no menu deste utilizador
        var allowed = navItems().map(function (n) { return n.url.split('#')[0]; });
        return actions.filter(function (a) {
            return a.external || a.url === base || allowed.some(function (u) { return u === a.url || u.indexOf(a.url) === 0; });
        });
    }

    function openSearchModal(prefill) {
        var existing = document.getElementById('wn-search-modal');
        if (existing) {
            var inp = existing.querySelector('input');
            inp.focus();
            if (prefill) { inp.value = prefill; inp.dispatchEvent(new Event('input')); }
            return;
        }

        var nav = navItems();
        var actions = quickActions();
        var active = 0;
        var timer = null;
        var lastQuery = '';
        var remote = [];

        var overlay = make('div', { id: 'wn-search-modal', className: 'wn-cmdk-overlay' });
        overlay.innerHTML =
            '<div class="wn-cmdk" role="dialog" aria-modal="true" aria-label="Pesquisar">' +
                '<div class="wn-cmdk-input">' + ICON_SEARCH +
                    '<input type="text" autocomplete="off" spellcheck="false" placeholder="Pesquisar páginas do painel, conteúdos e ações…" aria-label="Pesquisar">' +
                    '<kbd>Esc</kbd>' +
                '</div>' +
                '<div class="wn-cmdk-list" role="listbox"></div>' +
                '<div class="wn-cmdk-foot"><span><kbd>↑</kbd><kbd>↓</kbd> navegar</span><span><kbd>Enter</kbd> abrir</span><span><kbd>Esc</kbd> fechar</span></div>' +
            '</div>';
        document.body.appendChild(overlay);

        var input = overlay.querySelector('input');
        var list = overlay.querySelector('.wn-cmdk-list');

        function itemHtml(item, i) {
            var icon = item.iconHtml || (item.icon ? '<i data-lucide="' + esc(item.icon) + '"></i>' : '');
            return '<a class="wn-cmdk-item" role="option" data-i="' + i + '" href="' + esc(item.url) + '"' + (item.external ? ' target="_blank" rel="noopener"' : '') + '>' +
                '<span class="wn-cmdk-icon">' + icon + '</span>' +
                '<span class="wn-cmdk-text"><span class="wn-cmdk-title">' + esc(item.title) + '</span>' +
                (item.meta ? '<span class="wn-cmdk-meta">' + esc(item.meta) + '</span>' : '') + '</span>' +
                (item.badge ? '<span class="wn-cmdk-badge">' + esc(item.badge) + '</span>' : '') +
            '</a>';
        }

        function render() {
            var q = input.value.trim().toLowerCase();
            var groups = [];
            if (!q) {
                groups.push({ label: 'Ações rápidas', items: actions });
            } else {
                var words = q.split(/\s+/);
                var navHits = nav.filter(function (n) {
                    return words.every(function (w) { return n.haystack.indexOf(w) !== -1; });
                }).slice(0, 8);
                if (navHits.length) groups.push({ label: 'Navegação', items: navHits });
                if (remote.length) groups.push({ label: 'Conteúdo', items: remote });
            }

            var flat = [];
            var html = '';
            groups.forEach(function (g) {
                html += '<div class="wn-cmdk-group"><div class="wn-cmdk-label">' + esc(g.label) + '</div>';
                g.items.forEach(function (item) { html += itemHtml(item, flat.length); flat.push(item); });
                html += '</div>';
            });

            if (!flat.length) {
                html = '<div class="wn-cmdk-empty">' + (q.length >= 2 && timer ? 'A pesquisar…' : 'Nenhum resultado para “' + esc(input.value.trim()) + '”.') + '</div>';
            }
            list.innerHTML = html;
            active = Math.min(active, Math.max(flat.length - 1, 0));
            highlight();
            if (window.lucide) window.lucide.createIcons();
        }

        function highlight() {
            var items = list.querySelectorAll('.wn-cmdk-item');
            items.forEach(function (el, i) { el.classList.toggle('is-active', i === active); });
            if (items[active]) items[active].scrollIntoView({ block: 'nearest' });
        }

        function fetchRemote(q) {
            if (q.length < 2) { remote = []; timer = null; render(); return; }
            var url = (cfg.ajaxUrl || 'admin-ajax.php') + '?action=wn_global_search&nonce=' + encodeURIComponent(cfg.nonce || '') + '&q=' + encodeURIComponent(q);
            fetch(url, { credentials: 'same-origin' })
                .then(function (r) { return r.json(); })
                .then(function (res) {
                    if (q !== lastQuery) return; // resposta de uma pesquisa antiga
                    remote = (res && res.success && res.data.items || []).map(function (it) {
                        return { title: it.title, meta: it.type, badge: it.status, url: it.url, icon: it.icon };
                    });
                    timer = null;
                    render();
                })
                .catch(function () { timer = null; render(); });
        }

        input.addEventListener('input', function () {
            var q = input.value.trim();
            lastQuery = q;
            active = 0;
            remote = [];
            clearTimeout(timer);
            timer = q.length >= 2 ? setTimeout(function () { fetchRemote(q); }, 220) : null;
            render();
        });

        input.addEventListener('keydown', function (e) {
            var count = list.querySelectorAll('.wn-cmdk-item').length;
            if (e.key === 'ArrowDown') { e.preventDefault(); active = count ? (active + 1) % count : 0; highlight(); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); active = count ? (active - 1 + count) % count : 0; highlight(); }
            else if (e.key === 'Enter') {
                var el = list.querySelectorAll('.wn-cmdk-item')[active];
                if (el) { e.preventDefault(); closeSearchModal(); el.click(); }
            }
        });

        list.addEventListener('mousemove', function (e) {
            var el = e.target.closest('.wn-cmdk-item');
            if (el && +el.getAttribute('data-i') !== active) { active = +el.getAttribute('data-i'); highlight(); }
        });
        list.addEventListener('click', function (e) {
            if (e.target.closest('.wn-cmdk-item')) closeSearchModal();
        });
        overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) closeSearchModal(); });

        if (prefill) input.value = prefill;
        input.dispatchEvent(new Event('input'));
        input.focus();
    }

    function closeSearchModal() {
        var m = document.getElementById('wn-search-modal');
        if (m) m.remove();
    }

    // ── Theme Filter Drawer ───────────────────────────────────────────────────

    function setupThemeFilterDrawer() {
        if (!window.jQuery) return;
        var $ = window.jQuery;

        $(document).on('click', '.drawer-toggle', function (e) {
            e.preventDefault();
            e.stopPropagation();
            var $btn = $(this);
            var $drawer = $('.filter-drawer');
            var $filter = $('.wp-filter');

            var isOpen = $drawer.hasClass('wn-drawer-open');
            if (isOpen) {
                $drawer.removeClass('wn-drawer-open');
                $filter.removeClass('show-filters');
                $btn.removeClass('open').attr('aria-expanded', 'false');
            } else {
                $drawer.addClass('wn-drawer-open');
                $filter.addClass('show-filters');
                $btn.addClass('open').attr('aria-expanded', 'true');
            }
        });

        $(document).on('click', function (e) {
            var $target = $(e.target);
            if ($target.closest('.filter-drawer').length === 0 && $target.closest('.drawer-toggle').length === 0) {
                $('.filter-drawer').removeClass('wn-drawer-open');
                $('.wp-filter').removeClass('show-filters');
                $('.drawer-toggle').removeClass('open').attr('aria-expanded', 'false');
            }
        });

        function closeDrawer() {
            $('.filter-drawer').removeClass('wn-drawer-open');
            $('.wp-filter').removeClass('show-filters');
            $('.drawer-toggle').removeClass('open').attr('aria-expanded', 'false');
        }

        $(document).on('click', '.filter-drawer .apply-filters, .filter-drawer .wn-sheet-close', function () {
            closeDrawer();
        });
        $(document).on('keydown', function (e) {
            if (e.key === 'Escape' && $('.filter-drawer').hasClass('wn-drawer-open')) closeDrawer();
        });

        // Cabeçalho da gaveta (título + fechar), como o Sheet do shadcn
        var drawer = document.querySelector('.filter-drawer');
        if (drawer && !drawer.querySelector('.wn-sheet-head')) {
            var head = document.createElement('div');
            head.className = 'wn-sheet-head';
            head.innerHTML = '<div><strong>Filtrar temas</strong><span>Escolha assunto, funcionalidades e disposição.</span></div>' +
                '<button type="button" class="wn-sheet-close" aria-label="Fechar"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>';
            drawer.insertBefore(head, drawer.firstChild);
        }
    }

    // ── Table Rows Per Page Controls ──────────────────────────────────────────

    function setupTablePaginationControls() {
        // Itens por página ficam no popover "Exibir" (opções de ecrã); controle separado desativado.
        if (!window.jQuery || !window.wnPerPageControl) return;
        var $ = window.jQuery;

        // Embaixo da tabela, junto da paginação (como nos data tables do shadcn);
        // sem tablenav inferior, fica no superior.
        var $tablenav = $('.tablenav.bottom').first();
        if (!$tablenav.length) $tablenav = $('.tablenav.top').first();
        if (!$tablenav.length) return;

        // Verifica se há tabela de listagem na página
        if (!$('table.wp-list-table').length) return;

        $tablenav.each(function () {
            var $nav = $(this);
            if ($nav.find('.wn-per-page-container').length) return;

            var currentVal = parseInt(cfg.perPage || 20, 10);
            var options = [10, 20, 50, 100];
            if (options.indexOf(currentVal) === -1) {
                options.push(currentVal);
                options.sort(function (a, b) { return a - b; });
            }

            var $wrap = $('<div class="wn-per-page-container"></div>');
            var $label = $('<label class="wn-per-page-label">Linhas:</label>');
            var $select = $('<select class="wn-per-page-select" title="Quantidade de itens exibidos por página"></select>');

            options.forEach(function (opt) {
                var $opt = $('<option></option>').val(opt).text(opt);
                if (opt === currentVal) {
                    $opt.prop('selected', true);
                }
                $select.append($opt);
            });

            $wrap.append($label).append($select);

            // Inserir antes ou dentro de .tablenav-pages se existir, ou no final de tablenav
            var $pages = $nav.find('.tablenav-pages');
            if ($pages.length) {
                $pages.before($wrap);
            } else {
                $nav.append($wrap);
            }

            $select.on('change', function () {
                var selectedVal = parseInt($(this).val(), 10);
                if (!selectedVal) return;

                $wrap.addClass('wn-loading');
                $select.prop('disabled', true);

                $.ajax({
                    url: cfg.ajaxUrl || 'admin-ajax.php',
                    type: 'POST',
                    data: {
                        action: 'wn_set_posts_per_page',
                        nonce: cfg.nonce,
                        screen_id: cfg.screenId || '',
                        per_page: selectedVal
                    },
                    success: function (res) {
                        cfg.perPage = selectedVal;
                        // Recarrega a página respeitando filtros atuais e voltando à página 1
                        var currentUrl = new URL(window.location.href);
                        currentUrl.searchParams.delete('paged');
                        window.location.href = currentUrl.toString();
                    },
                    error: function () {
                        $wrap.removeClass('wn-loading');
                        $select.prop('disabled', false);
                        alert('Não foi possível salvar a preferência.');
                    }
                });
            });
        });
    }

    // ── Utilities ─────────────────────────────────────────────────────────────





    function make(tag, attrs) {
        var n = document.createElement(tag);
        Object.keys(attrs).forEach(function (k) { n[k] = attrs[k]; });
        return n;
    }

    function esc(s) {
        return String(s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

})();

