<?php
/**
 * Soul UI — Painel
 * Substitui o painel do WordPress por seções configuráveis por utilizador:
 * visão geral, estado do conteúdo, visitas, mais acessados, tipos de conteúdo,
 * acesso rápido, card do site e atividade (abas).
 */

defined('ABSPATH') || exit;

class WP_Admin_UI_Dashboard
{
    const PREFS_META = 'wn_dashboard_sections';
    const NONCE      = 'wn_dashboard';
    const RANGES     = ['7d' => '7D', '30d' => '1M', '90d' => '3M', 'year' => '1A'];

    public static function init(): void
    {
        add_action('wp_dashboard_setup', [__CLASS__, 'remove_dashboard_widgets'], 999);
        add_action('welcome_panel', [__CLASS__, 'render_custom_dashboard']);
        add_action('admin_enqueue_scripts', [__CLASS__, 'enqueue_assets']);
        add_action('admin_footer', [__CLASS__, 'analytics_page_chart']);
        add_filter('get_user_metadata', [__CLASS__, 'force_welcome_panel'], 10, 4);
        add_action('wp_ajax_wn_dashboard_prefs', [__CLASS__, 'ajax_save_prefs']);
    }

    public static function force_welcome_panel($value, $object_id, $meta_key, $single)
    {
        if ($meta_key === 'show_welcome_panel') {
            return 1;
        }
        return $value;
    }

    public static function remove_dashboard_widgets(): void
    {
        global $wp_meta_boxes;
        $wp_meta_boxes['dashboard'] = [];
    }

    public static function enqueue_assets($hook = ''): void
    {
        $screen = get_current_screen();
        if ('index.php' !== $hook && (!$screen || $screen->id !== 'dashboard')) {
            return;
        }

        // Nome exclusivo: "wp-admin-dashboard" pode colidir com um estilo do próprio WordPress.
        wp_enqueue_style(
            'wn-dashboard-style',
            WP_ADMIN_UI_URL . 'assets/admin-dashboard.css',
            [],
            WP_ADMIN_UI_ASSET_VER
        );

        // No <head>, para o PJAX do Soul UI carregá-lo também ao chegar pelo menu.
        // O endereço AJAX e o nonce ficam em data-* no próprio painel.
        wp_enqueue_script(
            'wn-admin-dashboard',
            WP_ADMIN_UI_URL . 'assets/admin-dashboard.js',
            [],
            WP_ADMIN_UI_ASSET_VER,
            false
        );
    }

    /* ── Seções e preferências ─────────────────────────────────────────── */

    /**
     * Seções disponíveis: chave => [rótulo, coluna].
     */
    private static function sections(): array
    {
        return [
            'overview' => ['Visão geral', 'main'],
            'status'   => ['Estado do conteúdo', 'main'],
            'visits'   => ['Visitas', 'main'],
            'top'      => ['Mais acessados', 'main'],
            'types'    => ['Tipos de conteúdo', 'main'],
            'quick'    => ['Acesso rápido', 'main'],
            'site'     => ['Card do site', 'side'],
            'feed'     => ['Atividade', 'side'],
        ];
    }

    /**
     * Ordem e visibilidade escolhidas pelo utilizador (todas visíveis por padrão).
     *
     * @return array<int, array{key:string, on:bool}>
     */
    private static function prefs(): array
    {
        $all   = array_keys(self::sections());
        $saved = get_user_meta(get_current_user_id(), self::PREFS_META, true);
        $out   = [];

        if (is_array($saved)) {
            foreach ($saved as $row) {
                $key = is_array($row) ? (string) ($row['key'] ?? '') : '';
                if (in_array($key, $all, true) && !isset($out[$key])) {
                    $out[$key] = ['key' => $key, 'on' => !empty($row['on'])];
                }
            }
        }
        // Seções novas (ou nunca salvas) entram visíveis no fim.
        foreach ($all as $key) {
            if (!isset($out[$key])) {
                $out[$key] = ['key' => $key, 'on' => true];
            }
        }
        return array_values($out);
    }

    public static function ajax_save_prefs(): void
    {
        check_ajax_referer(self::NONCE, 'nonce');
        if (!current_user_can('read')) {
            wp_send_json_error(['message' => 'Sem permissão.'], 403);
        }

        $all  = array_keys(self::sections());
        $raw  = isset($_POST['sections']) ? json_decode(wp_unslash((string) $_POST['sections']), true) : null;
        $rows = [];
        foreach ((array) $raw as $row) {
            $key = is_array($row) ? sanitize_key((string) ($row['key'] ?? '')) : '';
            if (in_array($key, $all, true)) {
                $rows[$key] = ['key' => $key, 'on' => !empty($row['on'])];
            }
        }
        update_user_meta(get_current_user_id(), self::PREFS_META, array_values($rows));
        wp_send_json_success();
    }

    /* ── Dados ─────────────────────────────────────────────────────────── */

    private static function current_range(): string
    {
        $range = isset($_GET['wn_range']) ? sanitize_key(wp_unslash($_GET['wn_range'])) : '7d';
        return isset(self::RANGES[$range]) ? $range : '7d';
    }

    /**
     * Tipos de conteúdo públicos que o utilizador pode ver no menu.
     */
    private static function content_types(): array
    {
        $types = [];
        foreach (get_post_types(['public' => true], 'objects') as $type) {
            if ('attachment' === $type->name) {
                continue;
            }
            $handle = 'post' === $type->name ? 'edit.php' : 'edit.php?post_type=' . $type->name;
            if (self::is_menu_available($handle)) {
                $types[$type->name] = $type;
            }
        }
        return $types;
    }

    private static function list_url(string $type, array $args = []): string
    {
        $base = 'post' === $type ? 'edit.php' : 'edit.php?post_type=' . $type;
        return add_query_arg($args, admin_url($base));
    }

    private static function format_number(int $n): string
    {
        return number_format_i18n($n);
    }

    private static function analytics_available(): bool
    {
        return class_exists('WP_Analytics_DB') && self::is_menu_available('wp-analytics');
    }

    /* ── Renderização ──────────────────────────────────────────────────── */

    public static function render_custom_dashboard(): void
    {
        $screen = get_current_screen();
        if (!$screen || $screen->id !== 'dashboard') {
            return;
        }

        $user     = wp_get_current_user();
        $types    = self::content_types();
        $range    = self::current_range();
        $sections = self::sections();
        $prefs    = self::prefs();

        $main = '';
        $side = '';
        foreach ($prefs as $pref) {
            if (!$pref['on']) {
                continue;
            }
            $html = self::render_section($pref['key'], $types, $range);
            if ('' === $html) {
                continue;
            }
            if ('side' === $sections[$pref['key']][1]) {
                $side .= $html;
            } else {
                $main .= $html;
            }
        }

        $first_type = isset($types['post']) ? 'post' : (string) array_key_first($types);
        $new_label  = $first_type ? ($types[$first_type]->labels->add_new_item ?? 'Adicionar') : '';
        ?>
        <div id="wn-dashboard-wrap" class="dx" data-ajax-url="<?php echo esc_url(admin_url('admin-ajax.php')); ?>" data-nonce="<?php echo esc_attr(wp_create_nonce(self::NONCE)); ?>">
            <div class="dx-head">
                <div>
                    <h1><?php echo esc_html(self::get_greeting($user->display_name)); ?></h1>
                    <p><?php echo esc_html(ucfirst(date_i18n('l, j \d\e F'))); ?> · aqui está o resumo do seu site.</p>
                </div>
                <div class="dx-head-actions">
                    <button type="button" class="button dx-customize-btn" aria-expanded="false" aria-controls="dx-customize">
                        <i data-lucide="layout-grid"></i>Personalizar
                    </button>
                    <?php if ($first_type): ?>
                        <a class="button button-primary" href="<?php echo esc_url(admin_url('post-new.php' . ('post' === $first_type ? '' : '?post_type=' . $first_type))); ?>">
                            <i data-lucide="plus"></i><?php echo esc_html($new_label); ?>
                        </a>
                    <?php endif; ?>
                </div>
            </div>

            <?php self::render_customizer($prefs, $sections); ?>

            <div class="dx-grid<?php echo '' === $side ? ' is-single' : ''; ?>">
                <div class="dx-main"><?php echo $main; // phpcs:ignore WordPress.Security.EscapeOutput -- montado com esc_* em cada seção ?></div>
                <?php if ('' !== $side): ?>
                    <aside class="dx-side"><?php echo $side; // phpcs:ignore WordPress.Security.EscapeOutput ?></aside>
                <?php endif; ?>
            </div>
        </div>
        <?php
    }

    private static function render_customizer(array $prefs, array $sections): void
    {
        ?>
        <div id="dx-customize" class="dx-card dx-customize" hidden>
            <div class="dx-customize-head">
                <strong>Personalizar painel</strong>
                <span class="dx-muted">Escolha as seções e a ordem. Fica guardado para o seu utilizador.</span>
            </div>
            <ul class="dx-customize-list">
                <?php foreach ($prefs as $pref): ?>
                    <li data-key="<?php echo esc_attr($pref['key']); ?>">
                        <label>
                            <input type="checkbox" <?php checked($pref['on']); ?>>
                            <span><?php echo esc_html($sections[$pref['key']][0]); ?></span>
                            <span class="dx-muted"><?php echo 'side' === $sections[$pref['key']][1] ? 'Coluna lateral' : 'Coluna principal'; ?></span>
                        </label>
                        <span class="dx-order">
                            <button type="button" class="dx-move" data-dir="-1" aria-label="Subir"><i data-lucide="chevron-up"></i></button>
                            <button type="button" class="dx-move" data-dir="1" aria-label="Descer"><i data-lucide="chevron-down"></i></button>
                        </span>
                    </li>
                <?php endforeach; ?>
            </ul>
            <div class="dx-customize-foot">
                <button type="button" class="button dx-customize-cancel">Cancelar</button>
                <button type="button" class="button button-primary dx-customize-save">Guardar</button>
            </div>
        </div>
        <?php
    }

    private static function render_section(string $key, array $types, string $range): string
    {
        ob_start();
        switch ($key) {
            case 'overview':
                self::section_overview($types);
                break;
            case 'status':
                self::section_status($types);
                break;
            case 'visits':
                self::section_visits($range);
                break;
            case 'top':
                self::section_top($range);
                break;
            case 'types':
                self::section_types($types);
                break;
            case 'quick':
                self::section_quick();
                break;
            case 'site':
                self::section_site();
                break;
            case 'feed':
                self::section_feed($types);
                break;
        }
        return (string) ob_get_clean();
    }

    private static function section_head(string $title, string $link_label = '', string $link_url = ''): void
    {
        ?>
        <div class="dx-section-title">
            <h2><?php echo esc_html($title); ?></h2>
            <?php if ($link_url): ?>
                <a class="dx-link" href="<?php echo esc_url($link_url); ?>"><?php echo esc_html($link_label); ?><i data-lucide="arrow-right"></i></a>
            <?php endif; ?>
        </div>
        <?php
    }

    private static function section_overview(array $types): void
    {
        $score = self::get_site_health_score();
        $color = $score >= 80 ? '#16a34a' : ($score >= 50 ? '#f59e0b' : '#dc2626');
        $dash  = round($score * 0.974, 1); // circunferência ≈ 97,4 para r = 15,5
        $cards = array_slice($types, 0, 3, true);
        ?>
        <section class="dx-section">
            <?php self::section_head('Visão geral'); ?>
            <div class="dx-kpis" style="--dx-cols: <?php echo (int) count($cards); ?>">
                <a class="dx-card dx-kpi" href="<?php echo esc_url(admin_url('site-health.php')); ?>">
                    <svg class="dx-ring" viewBox="0 0 36 36" aria-hidden="true">
                        <circle cx="18" cy="18" r="15.5" fill="none" stroke="#f4f4f5" stroke-width="3.5"/>
                        <circle cx="18" cy="18" r="15.5" fill="none" stroke="<?php echo esc_attr($color); ?>" stroke-width="3.5" stroke-linecap="round" stroke-dasharray="<?php echo esc_attr($dash); ?> 100" transform="rotate(-90 18 18)"/>
                        <text x="18" y="21.5" text-anchor="middle" font-size="9" font-weight="700" fill="currentColor"><?php echo (int) $score; ?></text>
                    </svg>
                    <div>
                        <div class="dx-kpi-label">Saúde do site</div>
                        <div class="dx-kpi-value dx-kpi-value--sm"><?php echo esc_html(self::get_site_health_label($score)); ?></div>
                    </div>
                </a>
                <?php foreach ($cards as $name => $type):
                    $count = (int) (wp_count_posts($name)->publish ?? 0); ?>
                    <a class="dx-card dx-kpi" href="<?php echo esc_url(self::list_url($name)); ?>">
                        <span class="dx-ico"><i data-lucide="<?php echo esc_attr(self::type_icon($name)); ?>"></i></span>
                        <div>
                            <div class="dx-kpi-label"><?php echo esc_html($type->labels->name); ?></div>
                            <div class="dx-kpi-value"><?php echo esc_html(self::format_number($count)); ?></div>
                        </div>
                    </a>
                <?php endforeach; ?>
            </div>
        </section>
        <?php
    }

    private static function section_status(array $types): void
    {
        $statuses = [
            'publish' => ['Publicados', '#16a34a'],
            'draft'   => ['Rascunhos', '#a1a1aa'],
            'pending' => ['Pendentes', '#f59e0b'],
            'future'  => ['Agendados', '#3b82f6'],
            'trash'   => ['Lixeira', '#ef4444'],
        ];
        $totals = array_fill_keys(array_keys($statuses), 0);
        $detail = array_fill_keys(array_keys($statuses), []);
        foreach ($types as $name => $type) {
            $counts = wp_count_posts($name);
            foreach ($statuses as $status => $_) {
                $n = (int) ($counts->$status ?? 0);
                $totals[$status] += $n;
                if ($n) {
                    $detail[$status][] = $type->labels->name . ': ' . $n;
                }
            }
        }
        $main_type = isset($types['post']) ? 'post' : (string) array_key_first($types);
        ?>
        <section class="dx-section">
            <?php self::section_head('Estado do conteúdo'); ?>
            <div class="dx-status">
                <?php foreach ($statuses as $status => [$label, $color]): ?>
                    <a class="dx-card dx-st" href="<?php echo esc_url(self::list_url($main_type, ['post_status' => $status])); ?>"
                        title="<?php echo esc_attr(implode(' · ', $detail[$status]) ?: 'Nenhum'); ?>">
                        <div class="dx-st-top"><span class="dx-sq" style="background: <?php echo esc_attr($color); ?>"></span><?php echo esc_html($label); ?></div>
                        <div class="dx-st-value"><?php echo esc_html(self::format_number($totals[$status])); ?></div>
                    </a>
                <?php endforeach; ?>
            </div>
        </section>
        <?php
    }

    private static function section_visits(string $range): void
    {
        if (!self::analytics_available()) {
            return;
        }
        $data = WP_Analytics_DB::get_analytics_data($range);
        $diff = (float) ($data['views_diff'] ?? 0);
        ?>
        <section class="dx-section">
            <?php self::section_head('Visitas', 'Abrir Analytics', admin_url('admin.php?page=wp-analytics')); ?>
            <div class="dx-card dx-chart">
                <div class="dx-chart-head">
                    <div>
                        <div class="dx-eyebrow">Visualizações no período</div>
                        <div class="dx-big">
                            <?php echo esc_html(self::format_number((int) ($data['total_views'] ?? 0))); ?>
                            <span class="dx-trend <?php echo $diff >= 0 ? 'dx-up' : 'dx-down'; ?>"><?php echo esc_html(($diff >= 0 ? '+' : '') . number_format_i18n($diff, 1) . '%'); ?></span>
                        </div>
                        <div class="dx-legend">
                            <span><i class="dx-legend-views"></i>Visualizações</span>
                            <span><i class="dx-legend-visitors"></i>Visitantes únicos · <?php echo esc_html(self::format_number((int) ($data['total_visitors'] ?? 0))); ?></span>
                        </div>
                    </div>
                    <nav class="dx-seg" aria-label="Período">
                        <?php foreach (self::RANGES as $key => $label): ?>
                            <a href="<?php echo esc_url(add_query_arg('wn_range', $key, admin_url('index.php'))); ?>" class="<?php echo $key === $range ? 'is-on' : ''; ?>"><?php echo esc_html($label); ?></a>
                        <?php endforeach; ?>
                    </nav>
                </div>
                <?php echo self::chart_svg((array) ($data['chart_data'] ?? [])); // phpcs:ignore WordPress.Security.EscapeOutput -- SVG montado com valores numéricos e esc_html ?>
            </div>
        </section>
        <?php
    }

    /**
     * Gráfico de linha (visualizações + visitantes) em SVG, desenhado no servidor.
     */
    private static function chart_svg(array $points): string
    {
        $count = count($points);
        if ($count < 2) {
            return '<p class="dx-empty">Ainda não há visitas registradas neste período.</p>';
        }

        $w = 760;
        $h = 190;
        $pad = 8;
        $max = 1;
        foreach ($points as $p) {
            $max = max($max, (int) ($p['views'] ?? 0));
        }
        $max = (int) ceil($max * 1.15);

        $coords = static function (string $key) use ($points, $count, $w, $h, $pad, $max): array {
            $out = [];
            foreach (array_values($points) as $i => $p) {
                $x = $pad + $i * ($w - 2 * $pad) / ($count - 1);
                $y = $h - $pad - ((int) ($p[$key] ?? 0)) / $max * ($h - 2 * $pad);
                $out[] = [round($x, 1), round($y, 1)];
            }
            return $out;
        };
        $line = static function (array $c): string {
            return 'M' . implode(' L', array_map(static fn($p) => $p[0] . ',' . $p[1], $c));
        };

        $views    = $coords('views');
        $visitors = $coords('visitors');
        $area     = $line($views) . ' L' . end($views)[0] . ',' . ($h - $pad) . ' L' . $pad . ',' . ($h - $pad) . ' Z';

        $grid = '';
        foreach ([0.25, 0.5, 0.75] as $f) {
            $y = round($pad + $f * ($h - 2 * $pad), 1);
            $grid .= '<line x1="0" x2="' . $w . '" y1="' . $y . '" y2="' . $y . '" class="dx-grid-line"/>';
        }

        // Rótulos e pontos em HTML (posição em %): o SVG estica na largura e distorceria texto/círculos.
        $labels = '';
        $data   = [];
        $step   = max(1, (int) ceil($count / 8));
        foreach (array_values($points) as $i => $p) {
            $xp = round($views[$i][0] / $w * 100, 3);
            $data[] = [
                'x'  => $xp,
                'yv' => round($views[$i][1] / $h * 100, 3),
                'yu' => round($visitors[$i][1] / $h * 100, 3),
                'l'  => (string) ($p['label'] ?? ''),
                'v'  => (int) ($p['views'] ?? 0),
                'u'  => (int) ($p['visitors'] ?? 0),
            ];
            if ($i % $step !== 0 && $i !== $count - 1) {
                continue;
            }
            $cls = 0 === $i ? ' is-first' : ($i === $count - 1 ? ' is-last' : '');
            $labels .= '<span class="dx-xl' . $cls . '" style="left:' . $xp . '%">' . esc_html((string) ($p['label'] ?? '')) . '</span>';
        }

        return '<div class="dx-plot" data-points="' . esc_attr(wp_json_encode($data)) . '">'
            . '<svg class="dx-svg" viewBox="0 0 ' . $w . ' ' . $h . '" preserveAspectRatio="none" role="img" aria-label="Gráfico de visitas">'
            . $grid
            . '<path d="' . $area . '" class="dx-area"/>'
            . '<path d="' . $line($views) . '" class="dx-line-views"/>'
            . '<path d="' . $line($visitors) . '" class="dx-line-visitors"/>'
            . '</svg><div class="dx-xlabels">' . $labels . '</div></div>';
    }

    /**
     * Página do WP Analytics: troca o gráfico do plugin pelo mesmo gráfico do painel
     * (SVG na cor primária do esquema). O canvas original só é ocultado, para o
     * script do plugin continuar funcionando.
     */
    public static function analytics_page_chart(): void
    {
        // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- só leitura
        $page = isset($_GET['page']) ? sanitize_key(wp_unslash($_GET['page'])) : '';
        if ('wp-analytics' !== $page || !self::analytics_available()) {
            return;
        }

        // Período: segue o filtro do próprio plugin (nomes de parâmetro comuns).
        $range = '7d';
        foreach (['range', 'period', 'days', 'date_range', 'filter', 'wn_range'] as $key) {
            // phpcs:ignore WordPress.Security.NonceVerification.Recommended
            if (!isset($_GET[$key])) {
                continue;
            }
            $v = sanitize_key(wp_unslash($_GET[$key])); // phpcs:ignore WordPress.Security.NonceVerification.Recommended
            if (isset(self::RANGES[$v])) {
                $range = $v;
            } elseif (preg_match('/(\d+)/', $v, $m)) {
                $n = (int) $m[1];
                $range = $n >= 365 ? 'year' : ($n >= 90 ? '90d' : ($n >= 30 ? '30d' : '7d'));
            } elseif (false !== strpos($v, 'year') || false !== strpos($v, 'ano')) {
                $range = 'year';
            }
            break;
        }

        $data = WP_Analytics_DB::get_analytics_data($range);
        ?>
        <template id="wn-an-chart">
            <div class="wn-an-chart">
                <div class="dx-legend">
                    <span><i class="dx-legend-views"></i>Visualizações</span>
                    <span><i class="dx-legend-visitors"></i>Visitantes únicos</span>
                </div>
                <?php echo self::chart_svg((array) ($data['chart_data'] ?? [])); // phpcs:ignore WordPress.Security.EscapeOutput -- SVG com valores numéricos e esc_html ?>
            </div>
        </template>
        <script>
        (function () {
            var tpl = document.getElementById('wn-an-chart');
            if (!tpl) return;
            function swap() {
                if (document.querySelector('.wn-an-chart')) return true;
                // O gráfico de linha principal é o canvas mais largo visível na página.
                var best = null, bw = 0;
                document.querySelectorAll('.wrap canvas').forEach(function (c) {
                    var w = c.getBoundingClientRect().width;
                    if (w > bw) { bw = w; best = c; }
                });
                if (!best || bw < 300) return false;
                var box = best.parentElement;
                best.style.display = 'none';
                box.classList.add('wn-an-host');
                box.appendChild(tpl.content.cloneNode(true));
                return true;
            }
            if (!swap()) {
                var tries = 0, t = setInterval(function () { if (swap() || ++tries > 20) clearInterval(t); }, 250);
            }
        })();
        </script>
        <?php
    }

    private static function section_top(string $range): void
    {
        if (!self::analytics_available()) {
            return;
        }
        $rows = [];
        foreach (WP_Analytics_DB::get_top_posts($range, 8) as $row) {
            $post = get_post($row['post_id']);
            if (!$post || 'trash' === $post->post_status) {
                continue;
            }
            $type = get_post_type_object($post->post_type);
            $rows[] = [
                'title'  => get_the_title($post) ?: '(sem título)',
                'edit'   => get_edit_post_link($post->ID, 'url') ?: get_permalink($post),
                'type'   => $type ? $type->labels->singular_name : $post->post_type,
                'slug'   => $post->post_type,
                'views'  => $row['views'],
                'edited' => human_time_diff((int) get_post_modified_time('U', true, $post), time()),
            ];
            if (count($rows) >= 5) {
                break;
            }
        }
        $max = $rows ? max(array_column($rows, 'views')) : 1;
        $label = self::RANGES[$range] ?? '7D';
        ?>
        <section class="dx-section">
            <?php self::section_head('Mais acessados', 'Ver relatório', admin_url('admin.php?page=wp-analytics')); ?>
            <div class="dx-card">
                <?php if (!$rows): ?>
                    <p class="dx-empty">Ainda não há visitas a conteúdos neste período.</p>
                <?php else: ?>
                    <table class="dx-table">
                        <thead><tr><th>Conteúdo</th><th>Tipo</th><th class="num">Visitas (<?php echo esc_html($label); ?>)</th><th>Última edição</th></tr></thead>
                        <tbody>
                            <?php foreach ($rows as $r): ?>
                                <tr>
                                    <td class="dx-title"><a href="<?php echo esc_url($r['edit']); ?>"><?php echo esc_html($r['title']); ?></a></td>
                                    <td><span class="dx-pill"><i style="background: <?php echo esc_attr(self::type_color($r['slug'])); ?>"></i><?php echo esc_html($r['type']); ?></span></td>
                                    <td class="num"><span class="dx-bar"><b style="width: <?php echo (int) round($r['views'] / $max * 100); ?>%"></b></span><?php echo esc_html(self::format_number($r['views'])); ?></td>
                                    <td class="dx-muted">há <?php echo esc_html($r['edited']); ?></td>
                                </tr>
                            <?php endforeach; ?>
                        </tbody>
                    </table>
                <?php endif; ?>
            </div>
        </section>
        <?php
    }

    private static function section_types(array $types): void
    {
        $custom = array_diff_key($types, array_flip(['post', 'page', 'product']));
        if (!$custom) {
            return;
        }
        ?>
        <section class="dx-section">
            <?php self::section_head('Tipos de conteúdo'); ?>
            <div class="dx-quick">
                <?php foreach ($custom as $name => $type):
                    $count = (int) (wp_count_posts($name)->publish ?? 0); ?>
                    <div class="dx-card dx-q">
                        <span class="dx-ico"><i data-lucide="<?php echo esc_attr(self::type_icon($name)); ?>"></i></span>
                        <a class="dx-q-text" href="<?php echo esc_url(self::list_url($name)); ?>">
                            <span class="dx-q-title"><?php echo esc_html($type->labels->name); ?></span>
                            <span class="dx-q-sub"><?php echo esc_html(sprintf(_n('%s item', '%s itens', $count, 'soul-ui'), self::format_number($count))); ?></span>
                        </a>
                        <a class="button dx-q-add" href="<?php echo esc_url(admin_url('post-new.php?post_type=' . $name)); ?>" aria-label="<?php echo esc_attr($type->labels->add_new_item ?? 'Adicionar'); ?>"><i data-lucide="plus"></i></a>
                    </div>
                <?php endforeach; ?>
            </div>
        </section>
        <?php
    }

    private static function section_quick(): void
    {
        $items = [];
        if (self::is_menu_available('edit.php')) {
            $items[] = ['plus', 'Novo artigo', 'Escrever e publicar', admin_url('post-new.php')];
        }
        if (self::is_menu_available('edit.php?post_type=page')) {
            $items[] = ['file-plus', 'Nova página', 'Criar página', admin_url('post-new.php?post_type=page')];
        }
        if (self::is_menu_available('upload.php')) {
            $items[] = ['upload', 'Enviar mídia', 'Imagens e ficheiros', admin_url('media-new.php')];
        }
        if (self::is_menu_available('themes.php')) {
            $items[] = ['palette', 'Aparência', 'Temas e menus', admin_url('themes.php')];
        }
        if (self::is_menu_available('plugins.php')) {
            $items[] = ['plug', 'Plugins', 'Gerir extensões', admin_url('plugins.php')];
        }
        if (self::is_menu_available('options-general.php')) {
            $items[] = ['settings', 'Definições', 'Geral do site', admin_url('options-general.php')];
        }
        if (!$items) {
            return;
        }
        ?>
        <section class="dx-section">
            <?php self::section_head('Acesso rápido'); ?>
            <div class="dx-quick">
                <?php foreach ($items as [$icon, $title, $sub, $url]): ?>
                    <a class="dx-card dx-q" href="<?php echo esc_url($url); ?>">
                        <span class="dx-ico"><i data-lucide="<?php echo esc_attr($icon); ?>"></i></span>
                        <span class="dx-q-text"><span class="dx-q-title"><?php echo esc_html($title); ?></span><span class="dx-q-sub"><?php echo esc_html($sub); ?></span></span>
                    </a>
                <?php endforeach; ?>
            </div>
        </section>
        <?php
    }

    private static function section_site(): void
    {
        global $wp_version;
        $name    = get_bloginfo('name');
        $theme   = wp_get_theme();
        $updates = function_exists('wp_get_update_data') ? (int) (wp_get_update_data()['counts']['total'] ?? 0) : 0;
        $host    = wp_parse_url(home_url(), PHP_URL_HOST);
        ?>
        <section class="dx-card dx-site">
            <div class="dx-site-top">
                <div class="dx-site-logo"><?php echo esc_html(mb_strtoupper(mb_substr($name ?: 'W', 0, 1))); ?></div>
                <div>
                    <div class="dx-site-name"><?php echo esc_html($name); ?></div>
                    <a class="dx-site-url" href="<?php echo esc_url(home_url('/')); ?>" target="_blank" rel="noopener"><?php echo esc_html($host); ?></a>
                </div>
            </div>
            <dl class="dx-kv">
                <dt>Tema</dt><dd><?php echo esc_html($theme->get('Name') . ' ' . $theme->get('Version')); ?></dd>
                <dt>WordPress</dt><dd><?php echo esc_html($wp_version); ?></dd>
                <dt>PHP</dt><dd><?php echo esc_html(PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION); ?></dd>
            </dl>
            <?php if ($updates > 0 && current_user_can('update_core')): ?>
                <div class="dx-update">
                    <i data-lucide="circle-alert"></i>
                    <span><?php echo esc_html(sprintf(_n('%s atualização disponível', '%s atualizações disponíveis', $updates, 'soul-ui'), number_format_i18n($updates))); ?></span>
                    <a href="<?php echo esc_url(admin_url('update-core.php')); ?>">Ver</a>
                </div>
            <?php endif; ?>
        </section>
        <?php
    }

    private static function section_feed(array $types): void
    {
        $type_names = array_keys($types);

        $recent = $type_names ? get_posts([
            'post_type'      => $type_names,
            'post_status'    => ['publish', 'draft', 'pending', 'future', 'private'],
            'posts_per_page' => 6,
            'orderby'        => 'modified',
        ]) : [];

        $scheduled = $type_names ? get_posts([
            'post_type'      => $type_names,
            'post_status'    => 'future',
            'posts_per_page' => 6,
            'orderby'        => 'date',
            'order'          => 'ASC',
        ]) : [];

        $can_moderate = current_user_can('moderate_comments') && self::is_menu_available('edit-comments.php');
        $comments = $can_moderate ? get_comments(['status' => 'hold', 'number' => 6]) : [];
        $pending  = $can_moderate ? (int) wp_count_comments()->moderated : 0;
        ?>
        <section class="dx-card dx-feed-card" data-dx-tabs>
            <div class="dx-tabs" role="tablist">
                <button type="button" role="tab" class="is-on" data-tab="activity">Atividade</button>
                <?php if ($can_moderate): ?>
                    <button type="button" role="tab" data-tab="comments">Comentários<?php if ($pending): ?><b><?php echo (int) $pending; ?></b><?php endif; ?></button>
                <?php endif; ?>
                <button type="button" role="tab" data-tab="scheduled">Agendados<?php if ($scheduled): ?><b><?php echo count($scheduled); ?></b><?php endif; ?></button>
            </div>

            <div class="dx-feed" data-panel="activity">
                <?php if (!$recent): ?>
                    <p class="dx-empty">Nenhuma atividade recente.</p>
                <?php endif; ?>
                <?php foreach ($recent as $post):
                    $type = get_post_type_object($post->post_type); ?>
                    <a class="dx-feed-item" href="<?php echo esc_url(get_edit_post_link($post->ID, 'url')); ?>">
                        <span class="dx-ico"><i data-lucide="<?php echo esc_attr(self::type_icon($post->post_type)); ?>"></i></span>
                        <span>
                            <span class="dx-feed-title"><?php echo esc_html(get_the_title($post) ?: '(sem título)'); ?></span>
                            <span class="dx-feed-meta"><?php echo esc_html(($type ? $type->labels->singular_name : '') . ' · há ' . human_time_diff((int) get_post_modified_time('U', true, $post), time())); ?></span>
                        </span>
                    </a>
                <?php endforeach; ?>
            </div>

            <?php if ($can_moderate): ?>
                <div class="dx-feed" data-panel="comments" hidden>
                    <?php if (!$comments): ?>
                        <p class="dx-empty">Nenhum comentário a aguardar aprovação.</p>
                    <?php endif; ?>
                    <?php foreach ($comments as $comment): ?>
                        <a class="dx-feed-item" href="<?php echo esc_url(admin_url('comment.php?action=editcomment&c=' . (int) $comment->comment_ID)); ?>">
                            <span class="dx-ico"><i data-lucide="message-square"></i></span>
                            <span>
                                <span class="dx-feed-title"><?php echo esc_html($comment->comment_author ?: 'Anónimo'); ?></span>
                                <span class="dx-feed-meta"><?php echo esc_html(wp_trim_words(wp_strip_all_tags($comment->comment_content), 10)); ?></span>
                            </span>
                        </a>
                    <?php endforeach; ?>
                    <?php if ($pending): ?>
                        <a class="dx-feed-all" href="<?php echo esc_url(admin_url('edit-comments.php?comment_status=moderated')); ?>">Ver todos os pendentes</a>
                    <?php endif; ?>
                </div>
            <?php endif; ?>

            <div class="dx-feed" data-panel="scheduled" hidden>
                <?php if (!$scheduled): ?>
                    <p class="dx-empty">Nada agendado.</p>
                <?php endif; ?>
                <?php foreach ($scheduled as $post): ?>
                    <a class="dx-feed-item" href="<?php echo esc_url(get_edit_post_link($post->ID, 'url')); ?>">
                        <span class="dx-ico"><i data-lucide="calendar-clock"></i></span>
                        <span>
                            <span class="dx-feed-title"><?php echo esc_html(get_the_title($post) ?: '(sem título)'); ?></span>
                            <span class="dx-feed-meta"><?php echo esc_html(date_i18n('j M, H:i', strtotime($post->post_date))); ?></span>
                        </span>
                    </a>
                <?php endforeach; ?>
            </div>
        </section>
        <?php
    }

    /* ── Auxiliares ────────────────────────────────────────────────────── */

    private static function type_icon(string $type): string
    {
        $map = ['post' => 'file-text', 'page' => 'files', 'product' => 'package', 'attachment' => 'image'];
        return $map[$type] ?? 'folder-open';
    }

    private static function type_color(string $type): string
    {
        $map = ['post' => '#3b82f6', 'page' => '#a855f7', 'product' => '#f59e0b'];
        if (isset($map[$type])) {
            return $map[$type];
        }
        $palette = ['#16a34a', '#0ea5e9', '#ec4899', '#14b8a6', '#8b5cf6'];
        return $palette[abs(crc32($type)) % count($palette)];
    }

    private static function get_greeting(string $name): string
    {
        $hour = (int) current_time('H');
        if ($hour < 12)
            return "Bom dia, $name!";
        if ($hour < 18)
            return "Boa tarde, $name!";
        return "Boa noite, $name!";
    }

    private static function get_site_health_label(int $score): string
    {
        if ($score >= 80)
            return 'Ótimo estado';
        if ($score >= 50)
            return 'Precisa de atenção';
        return 'Estado crítico';
    }

    private static function get_site_health_score(): int
    {
        if (!class_exists('WP_Site_Health')) {
            require_once ABSPATH . 'wp-admin/includes/class-wp-site-health.php';
        }

        $get_results = get_transient('health-check-site-status-result');
        if (false !== $get_results) {
            $results = json_decode($get_results, true);
        } else {
            return 100;
        }

        if (empty($results))
            return 100;

        $critical = isset($results['critical']) ? (int) $results['critical'] : 0;
        $recommended = isset($results['recommended']) ? (int) $results['recommended'] : 0;

        $score = 100 - ($critical * 12) - ($recommended * 4);
        return max(0, min(100, $score));
    }

    private static function is_menu_available(string $handle): bool
    {
        global $menu, $submenu;

        if (empty($menu))
            return false;

        foreach ($menu as $m) {
            if ($m[2] === $handle)
                return true;
        }

        if (!empty($submenu)) {
            foreach ($submenu as $parent => $items) {
                foreach ($items as $s) {
                    if ($s[2] === $handle)
                        return true;
                }
            }
        }

        return false;
    }
}
