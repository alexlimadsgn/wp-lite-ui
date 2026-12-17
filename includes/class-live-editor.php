<?php
/**
 * Editor ao vivo no front-end.
 *
 * Quem tem permissão vê um lápis flutuante, clica nos textos para os reescrever
 * no próprio sítio e cria ou edita itens de CPT numa janela. Os textos da página
 * ficam numa tabela própria e são reaplicados em cada carregamento; os dados dos
 * posts são gravados nos próprios posts.
 */

defined('ABSPATH') || exit;

class WN_Live_Editor {

    const DB_VERSION            = '1.0.0';
    const TABLE_SUFFIX          = 'wn_live_edits';
    const NONCE_ACTION          = 'wn_live_editor';
    const MAX_HTML_BYTES        = 500000;
    const MAX_PATCHES_PER_PAGE  = 300;

    public static function init(): void {
        add_action('init', [__CLASS__, 'maybe_install_table'], 5);
        add_action('wp', [__CLASS__, 'watch_rendered_posts']);
        add_action('wp_enqueue_scripts', [__CLASS__, 'enqueue'], 20);

        add_action('wp_ajax_wn_le_save', [__CLASS__, 'ajax_save']);
        add_action('wp_ajax_wn_le_delete', [__CLASS__, 'ajax_delete']);
        add_action('wp_ajax_wn_le_post_info', [__CLASS__, 'ajax_post_info']);
        add_action('wp_ajax_wn_le_save_post', [__CLASS__, 'ajax_save_post']);
        add_action('wp_ajax_wn_le_type_info', [__CLASS__, 'ajax_type_info']);
        add_action('wp_ajax_wn_le_create_post', [__CLASS__, 'ajax_create_post']);
        add_action('wp_ajax_wn_le_trash_post', [__CLASS__, 'ajax_trash_post']);
        add_action('wp_ajax_wn_le_term_info', [__CLASS__, 'ajax_term_info']);
        add_action('wp_ajax_wn_le_save_term', [__CLASS__, 'ajax_save_term']);
        add_action('wp_ajax_wn_le_resolve_urls', [__CLASS__, 'ajax_resolve_urls']);
        add_action('wp_ajax_wn_le_image_info', [__CLASS__, 'ajax_image_info']);
        add_action('wp_ajax_wn_le_save_image', [__CLASS__, 'ajax_save_image']);
    }

    /* ---------------------------------------------------------------------
     * Banco de dados
     * ------------------------------------------------------------------ */

    public static function activate(): void {
        self::install_table();
    }

    public static function maybe_install_table(): void {
        if (get_option('wp_admin_ui_live_editor_db') === self::DB_VERSION) {
            return;
        }
        self::install_table();
    }

    public static function install_table(): void {
        global $wpdb;

        $table           = self::table();
        $charset_collate = $wpdb->get_charset_collate();

        $sql = "CREATE TABLE $table (
            id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
            page_path varchar(255) NOT NULL,
            page_hash char(32) NOT NULL,
            post_id bigint(20) unsigned NOT NULL DEFAULT 0,
            selector text NOT NULL,
            selector_hash char(32) NOT NULL,
            tag varchar(40) NOT NULL DEFAULT '',
            html longtext NOT NULL,
            original_hash varchar(40) NOT NULL DEFAULT '',
            user_id bigint(20) unsigned NOT NULL DEFAULT 0,
            updated_at datetime NOT NULL,
            PRIMARY KEY  (id),
            KEY page_hash (page_hash),
            UNIQUE KEY page_selector (page_hash, selector_hash)
        ) $charset_collate;";

        require_once ABSPATH . 'wp-admin/includes/upgrade.php';
        dbDelta($sql);

        update_option('wp_admin_ui_live_editor_db', self::DB_VERSION);
    }

    private static function table(): string {
        global $wpdb;
        return $wpdb->prefix . self::TABLE_SUFFIX;
    }

    private static function table_exists(): bool {
        static $exists = null;
        if ($exists !== null) {
            return $exists;
        }

        global $wpdb;
        $table  = self::table();
        $exists = (bool) $wpdb->get_var($wpdb->prepare('SHOW TABLES LIKE %s', $table));

        return $exists;
    }

    /* ---------------------------------------------------------------------
     * Utilidades de página
     * ------------------------------------------------------------------ */

    public static function normalize_path(string $path): string {
        $path = '/' . ltrim($path, '/');
        $path = (string) preg_replace('#/+#', '/', $path);

        if ($path !== '/') {
            $path = rtrim($path, '/');
        }

        return $path === '' ? '/' : $path;
    }

    private static function page_hash(string $path): string {
        return md5($path);
    }

    private static function current_page_path(): string {
        $uri  = isset($_SERVER['REQUEST_URI']) ? (string) $_SERVER['REQUEST_URI'] : '/';
        $path = wp_parse_url($uri, PHP_URL_PATH);

        return self::normalize_path(is_string($path) ? $path : '/');
    }

    private static function current_page_url(): string {
        $uri  = isset($_SERVER['REQUEST_URI']) ? (string) $_SERVER['REQUEST_URI'] : '/';
        $home = wp_parse_url(home_url('/'));

        $origin = ($home['scheme'] ?? 'https') . '://' . ($home['host'] ?? '');
        if (!empty($home['port'])) {
            $origin .= ':' . $home['port'];
        }

        return $origin . '/' . ltrim($uri, '/');
    }

    private static function url_for_path(string $path): string {
        $home = wp_parse_url(home_url('/'));

        $origin = ($home['scheme'] ?? 'https') . '://' . ($home['host'] ?? '');
        if (!empty($home['port'])) {
            $origin .= ':' . $home['port'];
        }

        return $origin . '/' . ltrim($path, '/');
    }

    /* ---------------------------------------------------------------------
     * Permissões
     * ------------------------------------------------------------------ */

    public static function capability(): string {
        return (string) apply_filters('wn_live_editor_capability', 'manage_options');
    }

    public static function user_can_edit(): bool {
        if (!is_user_logged_in()) {
            return false;
        }

        $cap = self::capability();
        $can = $cap === '' ? true : current_user_can($cap);

        if ($can && is_singular()) {
            $post_id = (int) get_queried_object_id();
            if ($post_id > 0) {
                $can = current_user_can('edit_post', $post_id);
            }
        }

        return (bool) apply_filters('wn_live_editor_user_can_edit', $can);
    }

    private static function check_caps(array $page): bool {
        if (!is_user_logged_in()) {
            return false;
        }

        $cap = self::capability();
        if ($cap !== '' && !current_user_can($cap)) {
            return false;
        }

        if (!empty($page['post_id'])) {
            return current_user_can('edit_post', (int) $page['post_id']);
        }

        return (bool) apply_filters('wn_live_editor_can_edit_page', true, $page);
    }

    /* ---------------------------------------------------------------------
     * Assets e dados para o JavaScript
     * ------------------------------------------------------------------ */

    private static function single_type(int $post_id): string {
        $type = $post_id ? (string) get_post_type($post_id) : '';

        return $type !== '' && !in_array($type, ['page', 'attachment'], true) && current_user_can('edit_post', $post_id) ? $type : '';
    }

    public static function enqueue(): void {
        if (
            is_admin() ||
            wp_doing_ajax() ||
            (defined('REST_REQUEST') && REST_REQUEST) ||
            is_feed() ||
            is_robots() ||
            is_trackback() ||
            is_embed() ||
            is_preview() ||
            is_customize_preview()
        ) {
            return;
        }

        if (isset($_SERVER['REQUEST_METHOD']) && strtoupper((string) $_SERVER['REQUEST_METHOD']) !== 'GET') {
            return;
        }

        $path     = self::current_page_path();
        $qid      = is_singular() ? (int) get_queried_object_id() : 0;
        $patches  = self::page_patches($path, $qid);
        $tpl_type = self::template_type_for($qid);
        $can_edit = self::user_can_edit();

        if (!$patches && !$can_edit) {
            return;
        }

        // O editor usa o mesmo código para trocar imagens, mesmo sem edições guardadas.
        if ($patches || $can_edit) {
            wp_enqueue_script(
                'wn-le-runtime',
                WN_LIVE_EDITOR_URL . 'assets/live-editor-runtime.js',
                [],
                WN_LIVE_EDITOR_ASSET_VER,
                true
            );

            wp_localize_script('wn-le-runtime', 'WN_LE_PATCHES', [
                'path'    => $path,
                'patches' => array_map([__CLASS__, 'patch_for_runtime'], $patches),
            ]);
        }

        if (!$can_edit) {
            return;
        }

        wp_enqueue_style(
            'wn-le',
            WN_LIVE_EDITOR_URL . 'assets/live-editor.css',
            [],
            WN_LIVE_EDITOR_ASSET_VER
        );

        // Biblioteca de Média do WordPress para as imagens dos itens.
        if (current_user_can('upload_files')) {
            wp_enqueue_media();
        }

        wp_enqueue_script(
            'wn-le',
            WN_LIVE_EDITOR_URL . 'assets/live-editor.js',
            ['wn-le-runtime'],
            WN_LIVE_EDITOR_ASSET_VER,
            true
        );

        wp_localize_script('wn-le', 'WN_LE', [
            'ajaxUrl'   => admin_url('admin-ajax.php'),
            'nonce'     => wp_create_nonce(self::NONCE_ACTION),
            'pagePath'  => $path,
            'pageUrl'   => self::current_page_url(),
            'postId'    => $qid,
            // Tipo do single aberto: as imagens da página são deste post.
            'singleType' => self::single_type($qid),
            'canEdit'   => true,
            'canMedia'  => current_user_can('upload_files'),
            'postTypes' => self::creatable_types(),
            'patches'   => array_map([__CLASS__, 'patch_for_editor'], $patches),
            // Single de um CPT/post: permite aplicar um texto fixo a todos os singles do tipo.
            'template'  => ($tpl_type !== '' && self::can_edit_template($tpl_type)) ? [
                'type'  => $tpl_type,
                'label' => (string) get_post_type_object($tpl_type)->labels->name,
                'title' => (string) get_the_title($qid),
            ] : null,
        ]);

        add_action('wp_footer', [__CLASS__, 'print_rendered_posts'], 5);
    }

    /* ---------------------------------------------------------------------
     * Posts desenhados pelo tema nesta página
     * ------------------------------------------------------------------ */

    /** @var array<int, true> IDs dos posts que o tema mostrou. */
    private static $rendered = [];

    /** @var array<int, WP_Term> Termos (categorias, etc.) que o tema pediu. */
    private static $rendered_terms = [];

    /**
     * Regista os posts que o tema mostra, para o editor reconhecer os cartões de
     * CPT mesmo quando não têm post_class() nem link para o post. Corre antes do
     * template porque os temas de blocos o desenham antes do <head>.
     */
    public static function watch_rendered_posts(): void {
        if (is_admin() || is_feed() || !self::user_can_edit()) {
            return;
        }

        add_action('the_post', static function ($post) {
            if ($post instanceof WP_Post) {
                self::$rendered[(int) $post->ID] = true;
            }
        });
        add_filter('the_title', static function ($title, $post_id = 0) {
            if ($post_id) {
                self::$rendered[(int) $post_id] = true;
            }
            return $title;
        }, 10, 2);
        add_filter('get_terms', static function ($terms) {
            foreach (is_array($terms) ? $terms : [] as $term) {
                if ($term instanceof WP_Term) {
                    self::$rendered_terms[(int) $term->term_id] = $term;
                }
            }
            return $terms;
        });
    }

    public static function print_rendered_posts(): void {
        $list = [];

        foreach (array_slice(array_keys(self::$rendered), 0, 200) as $id) {
            $post = get_post($id);
            $type = $post ? get_post_type_object($post->post_type) : null;
            if (!$type || !$type->show_ui || in_array($post->post_type, ['page', 'attachment'], true) || !current_user_can('edit_post', $id)) {
                continue;
            }

            $thumb = (string) get_post_meta((int) get_post_thumbnail_id($id), '_wp_attached_file', true);
            $list[] = [
                'id'    => $id,
                'type'  => $post->post_type,
                'title' => html_entity_decode(wp_strip_all_tags(get_the_title($post)), ENT_QUOTES, 'UTF-8'),
                'url'   => (string) get_permalink($post),
                'thumb' => pathinfo($thumb, PATHINFO_FILENAME),
            ];
        }

        $terms = array_filter(self::$rendered_terms, static function ($term) {
            return self::editable_taxonomy($term->taxonomy) && current_user_can('edit_term', $term->term_id);
        });
        foreach (array_slice($terms, 0, 200) as $term) {
            $link   = get_term_link($term);
            $list[] = [
                'id'    => (int) $term->term_id,
                'type'  => self::TAX_PREFIX . $term->taxonomy,
                'title' => html_entity_decode(wp_strip_all_tags($term->name), ENT_QUOTES, 'UTF-8'),
                'url'   => is_wp_error($link) ? '' : (string) $link,
            ];
        }

        wp_add_inline_script('wn-le', 'window.WN_LE && (WN_LE.rendered = ' . wp_json_encode($list, JSON_HEX_TAG | JSON_HEX_AMP) . ');', 'before');
    }

    private static function patch_for_runtime($row): array {
        return [
            'selector' => (string) $row->selector,
            'tag'      => (string) $row->tag,
            'html'     => (string) $row->html,
            'h'        => (string) $row->original_hash,
            // Modelo: só aplica se o HTML original do elemento for idêntico
            // (protege singles onde o bloco contém dados próprios do post).
            's'        => (isset($row->scope) && $row->scope === 'type') ? 1 : 0,
        ];
    }

    private static function patch_for_editor($row): array {
        return [
            'id'            => (int) $row->id,
            'selector'      => (string) $row->selector,
            'tag'           => (string) $row->tag,
            'html'          => (string) $row->html,
            'original_hash' => (string) $row->original_hash,
            'updated_at'    => (string) $row->updated_at,
            'scope'         => isset($row->scope) ? (string) $row->scope : 'page',
        ];
    }

    /* ---------------------------------------------------------------------
     * Edições de modelo (todos os singles de um tipo de post)
     * ------------------------------------------------------------------ */

    const TEMPLATE_PREFIX = '@single:';

    /** Tipo de post cujo single pode ter edições de modelo (páginas ficam de fora: cada uma é única). */
    private static function template_type_for(int $post_id): string {
        if ($post_id <= 0) {
            return '';
        }
        $type = get_post_type($post_id);
        if (!$type || $type === 'page' || $type === 'attachment') {
            return '';
        }
        $obj = get_post_type_object($type);
        if (!$obj || !$obj->public) {
            return '';
        }
        return (string) apply_filters('wn_live_editor_template_type', $type, $post_id);
    }

    private static function template_path(string $type): string {
        return self::TEMPLATE_PREFIX . $type;
    }

    private static function is_template_path(string $path): bool {
        return strpos($path, self::TEMPLATE_PREFIX) === 0;
    }

    /** Editar o modelo afeta posts de outros autores: exige edit_others_posts do tipo. */
    private static function can_edit_template(string $type): bool {
        $obj = get_post_type_object($type);
        if (!$obj) {
            return false;
        }
        $cap = self::capability();
        if ($cap !== '' && !current_user_can($cap)) {
            return false;
        }
        return current_user_can($obj->cap->edit_others_posts);
    }

    /** Edições de modelo primeiro (o HTML original do single), depois as da página. */
    private static function page_patches(string $path, int $post_id): array {
        $type = self::template_type_for($post_id);
        $rows = [];
        if ($type !== '') {
            foreach (self::get_patches(self::template_path($type)) as $row) {
                $row        = clone $row;
                $row->scope = 'type';
                $rows[]     = $row;
            }
        }
        foreach (self::get_patches($path) as $row) {
            $row        = clone $row;
            $row->scope = 'page';
            $rows[]     = $row;
        }
        return $rows;
    }

    public static function get_patches(string $path): array {
        if (!self::table_exists()) {
            return [];
        }

        global $wpdb;

        $cache_key = 'patches_' . self::page_hash($path);
        $cached    = wp_cache_get($cache_key, 'wn_live_editor');
        if (is_array($cached)) {
            return $cached;
        }

        $table = self::table();
        $rows  = $wpdb->get_results($wpdb->prepare(
            "SELECT id, selector, tag, html, original_hash, updated_at
             FROM $table
             WHERE page_hash = %s
             ORDER BY id ASC",
            self::page_hash($path)
        ));

        $rows = is_array($rows) ? $rows : [];
        wp_cache_set($cache_key, $rows, 'wn_live_editor', 300);

        return $rows;
    }

    private static function purge_caches(string $path, int $post_id, string $url): void {
        wp_cache_delete('patches_' . self::page_hash($path), 'wn_live_editor');

        if ($post_id > 0) {
            clean_post_cache($post_id);
        }

        do_action('wn_live_editor_saved', $post_id, $path, $url);

        if ($post_id > 0 && function_exists('rocket_clean_post')) {
            rocket_clean_post($post_id);
        }
        if (function_exists('rocket_clean_files')) {
            rocket_clean_files([$url]);
        }
        if ($post_id > 0 && function_exists('w3tc_flush_post')) {
            w3tc_flush_post($post_id);
        }
        if (function_exists('wp_cache_clear_cache')) {
            wp_cache_clear_cache();
        }
        if (function_exists('sg_cachepress_purge_cache')) {
            sg_cachepress_purge_cache();
        }
        if (function_exists('breeze_clear_all_cache')) {
            breeze_clear_all_cache();
        }

        do_action('litespeed_purge_url', $url);
    }

    /* ---------------------------------------------------------------------
     * AJAX
     * ------------------------------------------------------------------ */

    private static function request_page(): array {
        $page_url = isset($_POST['page_url']) ? esc_url_raw(wp_unslash($_POST['page_url'])) : '';
        if (!$page_url) {
            return [];
        }

        $home_host = wp_parse_url(home_url('/'), PHP_URL_HOST);
        $url_host  = wp_parse_url($page_url, PHP_URL_HOST);

        if (!$home_host || !$url_host || strcasecmp($home_host, $url_host) !== 0) {
            return [];
        }

        $path = wp_parse_url($page_url, PHP_URL_PATH);
        $path = self::normalize_path(is_string($path) ? $path : '/');

        $sent = isset($_POST['page_path']) ? wp_unslash($_POST['page_path']) : '';
        if (!is_string($sent) || self::normalize_path($sent) !== $path) {
            return [];
        }

        return [
            'url'     => $page_url,
            'path'    => $path,
            'post_id' => (int) url_to_postid($page_url),
        ];
    }

    /** O sufixo :not(wn-bg) distingue a imagem de fundo do texto do mesmo elemento. */
    private static function is_valid_selector(string $selector): bool {
        if ($selector === '' || strlen($selector) > 2000) {
            return false;
        }
        if (strpos($selector, '<') !== false || strpos($selector, "\n") !== false) {
            return false;
        }

        return (bool) preg_match(
            '/^body(?:\s*>\s*(?:[a-z][a-z0-9-]*(?::nth-of-type\(\d{1,6}\))?|#[A-Za-z][A-Za-z0-9_-]*))+(?::not\(wn-bg\))?$/',
            $selector
        );
    }

    public static function ajax_save(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        if (!is_user_logged_in()) {
            wp_send_json_error(['message' => 'Sessão expirada. Recarregue a página.'], 403);
        }

        $page = self::request_page();
        if (!$page) {
            wp_send_json_error(['message' => 'Página inválida. Recarregue a página.'], 400);
        }

        if (!self::check_caps($page)) {
            wp_send_json_error(['message' => 'Sem permissão para editar esta página.'], 403);
        }

        $selector = isset($_POST['selector']) ? trim(wp_unslash($_POST['selector'])) : '';
        if (!self::is_valid_selector($selector)) {
            wp_send_json_error(['message' => 'Elemento inválido. Selecione novamente.'], 400);
        }

        $tag = isset($_POST['tag']) ? strtolower(sanitize_text_field(wp_unslash($_POST['tag']))) : '';
        if (!preg_match('/^[a-z][a-z0-9-]{0,39}$/', $tag)) {
            $tag = '';
        }

        $html = isset($_POST['html']) ? wp_unslash($_POST['html']) : '';
        if (!is_string($html)) {
            $html = '';
        }
        if (strlen($html) > self::MAX_HTML_BYTES) {
            wp_send_json_error(['message' => 'O HTML é grande demais para ser salvo.'], 413);
        }

        $html = self::sanitize_fragment($html);

        $original_hash = isset($_POST['original_hash']) ? strtolower(sanitize_text_field(wp_unslash($_POST['original_hash']))) : '';
        if (!preg_match('/^[a-f0-9]{0,40}$/', $original_hash)) {
            $original_hash = '';
        }

        if (!self::table_exists()) {
            self::install_table();
        }

        global $wpdb;

        $table         = self::table();
        $path          = $page['path'];
        $selector_hash = md5($selector);

        // Âmbito: só esta página ou todos os singles do mesmo tipo de post.
        $scope = isset($_POST['scope']) && $_POST['scope'] === 'type' ? 'type' : 'page';
        $page_path_for_other = '';
        if ($scope === 'type') {
            $type = self::template_type_for((int) $page['post_id']);
            if ($type === '') {
                wp_send_json_error(['message' => 'Esta página não é um single de um tipo de conteúdo.'], 400);
            }
            if (!self::can_edit_template($type)) {
                wp_send_json_error(['message' => 'Sem permissão para editar o modelo deste tipo de conteúdo.'], 403);
            }
            $page_path_for_other = $path;
            $path                = self::template_path($type);
            $page['post_id']     = 0;
        }
        $page_hash = self::page_hash($path);

        // Ao passar uma edição desta página para o modelo, a edição da página é
        // substituída; o HTML original dela continua a ser a referência.
        // (O inverso não apaga o modelo: a edição da página sobrepõe-se só aqui.)
        if ($page_path_for_other !== '') {
            $other = $wpdb->get_row($wpdb->prepare(
                "SELECT id, original_hash FROM $table WHERE page_hash = %s AND selector_hash = %s",
                self::page_hash($page_path_for_other),
                $selector_hash
            ));
            if ($other) {
                if ((string) $other->original_hash !== '') {
                    $original_hash = (string) $other->original_hash;
                }
                $wpdb->delete($table, ['id' => (int) $other->id], ['%d']);
                wp_cache_delete('patches_' . self::page_hash($page_path_for_other), 'wn_live_editor');
            }
        }

        $existing = $wpdb->get_row($wpdb->prepare(
            "SELECT id, original_hash FROM $table WHERE page_hash = %s AND selector_hash = %s",
            $page_hash,
            $selector_hash
        ));

        if (!$existing) {
            $count = (int) $wpdb->get_var($wpdb->prepare(
                "SELECT COUNT(*) FROM $table WHERE page_hash = %s",
                $page_hash
            ));
            if ($count >= self::MAX_PATCHES_PER_PAGE) {
                wp_send_json_error(['message' => 'Esta página já tem o número máximo de edições.'], 400);
            }
        }

        // Reeditar mantém a referência ao HTML original do tema: é por ela que as
        // edições de modelo reconhecem o mesmo elemento nos outros singles.
        if ($existing && (string) $existing->original_hash !== '') {
            $original_hash = (string) $existing->original_hash;
        }

        $now  = current_time('mysql');
        $data = [
            'page_path'     => $path,
            'page_hash'     => $page_hash,
            'post_id'       => (int) $page['post_id'],
            'selector'      => $selector,
            'selector_hash' => $selector_hash,
            'tag'           => $tag,
            'html'          => $html,
            'original_hash' => $original_hash,
            'user_id'       => get_current_user_id(),
            'updated_at'    => $now,
        ];

        if ($existing) {
            $updated = $wpdb->update($table, $data, ['id' => (int) $existing->id]);
            if ($updated === false) {
                wp_send_json_error(['message' => 'Não foi possível salvar a edição.'], 500);
            }
            $id              = (int) $existing->id;
            $saved_original  = (string) $existing->original_hash;
        } else {
            $inserted = $wpdb->insert($table, $data);
            if (!$inserted) {
                // Pode ter havido uma gravação concorrente: tenta atualizar.
                $existing = $wpdb->get_row($wpdb->prepare(
                    "SELECT id, original_hash FROM $table WHERE page_hash = %s AND selector_hash = %s",
                    $page_hash,
                    $selector_hash
                ));
                if (!$existing) {
                    wp_send_json_error(['message' => 'Não foi possível salvar a edição.'], 500);
                }
                $wpdb->update($table, $data, ['id' => (int) $existing->id]);
                $id             = (int) $existing->id;
                $saved_original = (string) $existing->original_hash;
            } else {
                $id             = (int) $wpdb->insert_id;
                $saved_original = $original_hash;
            }
        }

        // Ao salvar um elemento pai, edições de elementos internos deixam de
        // fazer sentido: o HTML do pai já as substitui.
        $descendant_ids = $wpdb->get_col($wpdb->prepare(
            "SELECT id FROM $table WHERE page_hash = %s AND id <> %d AND selector LIKE %s",
            $page_hash,
            $id,
            $wpdb->esc_like($selector . ' > ') . '%'
        ));

        if ($descendant_ids) {
            $ids = array_map('intval', $descendant_ids);
            $wpdb->query("DELETE FROM $table WHERE id IN (" . implode(',', $ids) . ")");
        }

        self::purge_caches($path, (int) $page['post_id'], $page['url']);

        wp_send_json_success([
            'message' => 'Alterações salvas.',
            'patch'   => [
                'id'            => $id,
                'selector'      => $selector,
                'tag'           => $tag,
                'html'          => $html,
                'original_hash' => $saved_original,
                'updated_at'    => $now,
                'scope'         => $scope,
            ],
            'deleted_descendants' => count($descendant_ids),
        ]);
    }

    public static function ajax_delete(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        if (!is_user_logged_in()) {
            wp_send_json_error(['message' => 'Sessão expirada. Recarregue a página.'], 403);
        }

        $id = isset($_POST['id']) ? absint($_POST['id']) : 0;
        if (!$id) {
            wp_send_json_error(['message' => 'Edição inválida.'], 400);
        }

        if (!self::table_exists()) {
            wp_send_json_error(['message' => 'Nenhuma edição encontrada.'], 404);
        }

        global $wpdb;
        $table = self::table();
        $row   = $wpdb->get_row($wpdb->prepare("SELECT * FROM $table WHERE id = %d", $id));

        if (!$row) {
            wp_send_json_error(['message' => 'Edição não encontrada.'], 404);
        }

        $page = [
            'url'     => self::url_for_path((string) $row->page_path),
            'path'    => (string) $row->page_path,
            'post_id' => (int) $row->post_id,
        ];

        if (self::is_template_path($page['path'])) {
            $page['url'] = home_url('/');
            $allowed     = self::can_edit_template(substr($page['path'], strlen(self::TEMPLATE_PREFIX)));
        } else {
            $allowed = self::check_caps($page);
        }

        if (!$allowed) {
            wp_send_json_error(['message' => 'Sem permissão para reverter esta edição.'], 403);
        }

        $wpdb->delete($table, ['id' => $id], ['%d']);
        self::purge_caches($page['path'], $page['post_id'], $page['url']);

        wp_send_json_success(['message' => 'Edição revertida.']);
    }

    /* ---------------------------------------------------------------------
     * Dados reais do post: título, resumo, imagem destacada e
     * campos Meta Box, gravados no próprio post em vez de num patch de HTML.
     * ------------------------------------------------------------------ */

    /** Tipos de campo do Meta Box que o painel sabe editar. */
    private const FIELD_TYPES = ['text', 'textarea', 'wysiwyg', 'url', 'email', 'number', 'select', 'checkbox', 'single_image', 'image_advanced'];

    /** Tipos do Meta Box que guardam o valor da mesma forma que um dos anteriores. */
    private const FIELD_ALIASES = [
        'switch'       => 'checkbox',
        'radio'        => 'select',
        'image_upload' => 'image_advanced',
    ];

    /** Tipos de galeria (lista de IDs de imagens). */
    private const GALLERY_TYPES = ['image_advanced'];

    /** Garante permissão do editor ao vivo e de edição deste post. Devolve o post. */
    private static function editable_post(int $post_id): ?WP_Post {
        if (!is_user_logged_in() || !$post_id) {
            return null;
        }

        $cap = self::capability();
        if ($cap !== '' && !current_user_can($cap)) {
            return null;
        }

        $post = get_post($post_id);
        if (!$post || $post->post_type === 'attachment' || !current_user_can('edit_post', $post_id)) {
            return null;
        }

        return $post;
    }

    /** Tipo de post onde o utilizador pode criar itens pelo front. */
    private static function creatable_type(string $post_type): ?WP_Post_Type {
        if (!is_user_logged_in()) {
            return null;
        }

        $cap = self::capability();
        if ($cap !== '' && !current_user_can($cap)) {
            return null;
        }

        $type = get_post_type_object($post_type);
        if (!$type || !$type->show_ui || $post_type === 'attachment' || !current_user_can($type->cap->create_posts)) {
            return null;
        }

        return $type;
    }

    /**
     * Campos personalizados editáveis de um post (ou de um tipo, ao criar).
     * Lê os campos do Meta Box (sem clones) e permite acrescentar outros pelo
     * filtro `wn_live_editor_post_fields`.
     *
     * @param WP_Post|string $object Post existente ou slug do tipo de post.
     * @return array<string, array{id:string,name:string,type:string,options:?array}>
     */
    private static function post_fields($object): array {
        $fields = self::meta_box_fields($object instanceof WP_Post ? $object->ID : (string) $object, 'post');

        $fields = self::clean_fields(apply_filters('wn_live_editor_post_fields', $fields, $object));
        return $fields + self::visible_fields('post', $object instanceof WP_Post ? $object->post_type : (string) $object)['fields'];
    }

    /** Campos do Meta Box de um tipo de post (`post`) ou de uma taxonomia (`term`). */
    private static function meta_box_fields($object, string $object_type): array {
        $fields = [];

        if (function_exists('rwmb_get_object_fields')) {
            $mb = rwmb_get_object_fields($object, $object_type);
            if (is_array($mb)) {
                foreach ($mb as $field) {
                    if (!is_array($field) || empty($field['id']) || empty($field['type'])) {
                        continue;
                    }
                    $type = (string) $field['type'];
                    $type = self::FIELD_ALIASES[$type] ?? $type;
                    if (!in_array($type, self::FIELD_TYPES, true) || !empty($field['clone'])) {
                        continue;
                    }
                    // Galerias são múltiplas por natureza; os restantes múltiplos ficam de fora.
                    if (!empty($field['multiple']) && !in_array($type, self::GALLERY_TYPES, true)) {
                        continue;
                    }
                    $fields[(string) $field['id']] = [
                        'id'      => (string) $field['id'],
                        'name'    => (string) ($field['name'] ?? $field['id']),
                        'type'    => $type,
                        'options' => ($type === 'select' && !empty($field['options']) && is_array($field['options'])) ? array_map('strval', $field['options']) : null,
                    ];
                }
            }
        }

        return $fields;
    }

    /** Deixa só os campos bem declarados, de tipos que a janela sabe editar. */
    private static function clean_fields($fields): array {
        if (!is_array($fields)) {
            return [];
        }

        // Só campos declarados (Meta Box ou filtro) chegam aqui; nada é gravado fora desta lista.
        $clean = [];
        foreach ($fields as $field) {
            if (!is_array($field) || empty($field['id']) || !in_array($field['type'] ?? '', self::FIELD_TYPES, true)) {
                continue;
            }
            $id = (string) $field['id'];
            $clean[$id] = [
                'id'      => $id,
                'name'    => (string) ($field['name'] ?? $id),
                'type'    => (string) $field['type'],
                'options' => isset($field['options']) && is_array($field['options']) ? $field['options'] : null,
            ];
        }

        return $clean;
    }

    /** @var array<string, array> Resultado de visible_fields() neste pedido. */
    private static $visible = [];

    /**
     * Campos encontrados pelo texto que se vê nos cartões (`cards` do pedido).
     *
     * Um campo criado pelo tema não está declarado em lado nenhum: reconhece-se porque
     * o valor guardado é o texto do cartão. Olha para todos os cartões da lista, para o
     * campo aparecer também no item em que está vazio e nos itens novos.
     *
     * @return array{fields: array, excerpt: bool, content: bool}
     */
    private static function visible_fields(string $meta_type, string $kind): array {
        $cache = $meta_type . ':' . $kind;
        if (isset(self::$visible[$cache])) {
            return self::$visible[$cache];
        }

        $found  = ['fields' => [], 'excerpt' => false, 'content' => false];
        $cards  = isset($_POST['cards']) ? json_decode(wp_unslash((string) $_POST['cards']), true) : null;
        $levels = ['text' => 0, 'textarea' => 1, 'wysiwyg' => 2];

        foreach (array_slice(is_array($cards) ? $cards : [], 0, 12) as $card) {
            $id     = absint($card['id'] ?? 0);
            $texts  = array_slice(array_filter((array) ($card['texts'] ?? []), 'is_string'), 0, 12);
            $object = !$id || !$texts ? null : ($meta_type === 'post' ? get_post($id) : get_term($id, $kind));
            if ($meta_type === 'post' ? !($object instanceof WP_Post) || $object->post_type !== $kind : !($object instanceof WP_Term)) {
                continue;
            }
            if (!current_user_can($meta_type === 'post' ? 'edit_post' : 'edit_term', $id)) {
                continue;
            }

            $title = self::plain($meta_type === 'post' ? $object->post_title : $object->name);
            $texts = array_filter($texts, static function ($text) use ($title) {
                return self::plain($text) !== $title;
            });
            $shown = static function (string $value, string $key = '') use ($texts): bool {
                foreach ($texts as $text) {
                    if (self::text_matches($value, $text, $key)) {
                        return true;
                    }
                }
                return false;
            };

            if ($meta_type === 'post') {
                $found['excerpt'] = $found['excerpt'] || $shown((string) $object->post_excerpt);
                $found['content'] = $found['content'] || $shown((string) $object->post_content);
            }

            $meta = get_metadata($meta_type, $id);
            foreach (is_array($meta) ? $meta : [] as $key => $values) {
                $key   = (string) $key;
                $value = count((array) $values) === 1 && is_string($values[0] ?? null) ? $values[0] : '';
                if ($value === '' || preg_match(self::IMAGE_SKIP, $key) || is_serialized($value) || preg_match('~^\s*([\[{]|https?://)~', $value) || !$shown($value, $key)) {
                    continue;
                }
                $type = preg_match('/<[a-z][^>]*>/i', $value) ? 'wysiwyg' : (strlen($value) > 60 || strpos($value, "\n") !== false ? 'textarea' : 'text');
                if (!isset($found['fields'][$key]) || $levels[$type] > $levels[$found['fields'][$key]['type']]) {
                    $ref   = (string) ($meta['_' . $key][0] ?? '');
                    $ref   = strpos($ref, 'field_') === 0 ? $ref : '';
                    $acf   = $ref !== '' && function_exists('acf_get_field') ? acf_get_field($ref) : null;
                    $short = preg_replace('/^_?(' . preg_quote($kind, '/') . '[_-])?/', '', $key);
                    $found['fields'][$key] = [
                        'id'      => $key,
                        'name'    => (string) (is_array($acf) && !empty($acf['label']) ? $acf['label'] : self::image_label($short !== '' ? $short : $key)),
                        'type'    => $type,
                        'options' => null,
                        'raw'     => true,
                        'ref'     => $ref,
                    ];
                }
            }
        }

        return self::$visible[$cache] = $found;
    }

    /** Texto simples para comparar: igual a norm() do editor. */
    private static function plain(string $html): string {
        $text = html_entity_decode(wp_strip_all_tags((string) preg_replace('/<(br|\/p|\/li|\/h\d|\/div)\b[^>]*>/i', ' ', $html)), ENT_QUOTES, 'UTF-8');
        $text = strtr($text, ['‘' => "'", '’' => "'", '‚' => "'", '′' => "'", '“' => '"', '”' => '"', '„' => '"', '″' => '"', '«' => '"', '»' => '"', '–' => '-', '—' => '-', '…' => '...', "\u{00A0}" => ' ']);
        $text = trim((string) preg_replace(['/-{2,}/', '/\s+/u'], ['-', ' '], $text));
        return function_exists('mb_strtolower') ? mb_strtolower($text, 'UTF-8') : strtolower($text);
    }

    /** O texto do cartão mostra este valor? Igual a textMatches() do editor. */
    private static function text_matches(string $value, string $text, string $key = ''): bool {
        $value = self::plain($value);
        $text  = self::plain($text);
        if ($value === '' || $text === '' || preg_match('/^\W*\d{1,3}\W*$/', $text)) {
            return false;
        }
        if ($value === $text) {
            return true;
        }
        // Um parágrafo de um texto maior, ou um texto cortado com reticências.
        $part = rtrim((string) preg_replace('/\W*\.{3}\W*$/', '', $text));
        return strlen($part) >= 20 && strpos($value, $part) !== false;
    }

    private static function image_payload(int $id): ?array {
        if (!$id || !wp_attachment_is_image($id)) {
            return null;
        }
        return [
            'id'  => $id,
            'url' => (string) wp_get_attachment_image_url($id, 'large'),
            'alt' => (string) get_post_meta($id, '_wp_attachment_image_alt', true),
        ];
    }

    /** O tipo usa o editor de blocos? Nesse caso o conteúdo novo é gravado em blocos. */
    private static function uses_blocks(string $post_type): bool {
        return function_exists('use_block_editor_for_post_type') && use_block_editor_for_post_type($post_type);
    }

    private static function supports_payload(string $post_type): array {
        return [
            'title'     => post_type_supports($post_type, 'title'),
            'excerpt'   => post_type_supports($post_type, 'excerpt') || self::visible_fields('post', $post_type)['excerpt'],
            'content'   => post_type_supports($post_type, 'editor') || self::visible_fields('post', $post_type)['content'],
            'thumbnail' => post_type_supports($post_type, 'thumbnail') && current_theme_supports('post-thumbnails'),
        ];
    }

    private static function post_payload(WP_Post $post): array {
        $type   = get_post_type_object($post->post_type);
        $fields = self::field_values(self::post_fields($post), 'post', $post->ID);

        return [
            'id'        => $post->ID,
            'type'      => $post->post_type,
            'typeLabel' => $type ? (string) $type->labels->singular_name : $post->post_type,
            'status'    => $post->post_status,
            'title'     => (string) $post->post_title,
            'excerpt'   => (string) $post->post_excerpt,
            'content'   => (string) $post->post_content,
            'blocks'    => self::uses_blocks($post->post_type),
            'supports'  => self::supports_payload($post->post_type),
            'thumbnail' => self::image_payload((int) get_post_thumbnail_id($post->ID)),
            'fields'    => $fields,
            'editLink'  => (string) get_edit_post_link($post->ID, 'raw'),
            'canDelete' => current_user_can('delete_post', $post->ID),
        ];
    }

    /** Junta o valor guardado a cada campo. `$meta_type` é 'post' ou 'term'. */
    private static function field_values(array $defs, string $meta_type, int $id): array {
        $fields = [];

        foreach ($defs as $field) {
            if (in_array($field['type'], self::GALLERY_TYPES, true)) {
                $ids = array_filter(array_map('absint', (array) get_metadata($meta_type, $id, $field['id'], false)));
                $value = array_values(array_filter(array_map([__CLASS__, 'image_payload'], $ids)));
            } else {
                $raw = get_metadata($meta_type, $id, $field['id'], true);
                if ($field['type'] === 'single_image') {
                    $value = self::image_payload((int) $raw);
                } elseif ($field['type'] === 'checkbox') {
                    $value = !empty($raw);
                } else {
                    $value = is_scalar($raw) ? (string) $raw : '';
                }
            }
            $field['value'] = $value;
            $fields[] = $field;
        }

        return $fields;
    }

    private static function read_changes(): array {
        $changes = isset($_POST['changes']) ? json_decode(wp_unslash((string) $_POST['changes']), true) : null;
        return is_array($changes) ? $changes : [];
    }

    /**
     * Aplica imagem destacada e campos personalizados a um post.
     * Devolve uma mensagem de erro ou string vazia.
     */
    private static function apply_post_extras(WP_Post $post, array $changes): string {
        if (array_key_exists('thumbnail', $changes) && post_type_supports($post->post_type, 'thumbnail')) {
            $thumb = absint($changes['thumbnail']);
            if ($thumb === 0) {
                delete_post_thumbnail($post->ID);
            } elseif (wp_attachment_is_image($thumb)) {
                set_post_thumbnail($post->ID, $thumb);
            } else {
                return 'Imagem destacada inválida.';
            }
        }

        if (!empty($changes['meta']) && is_array($changes['meta'])) {
            self::write_fields(self::post_fields($post), $changes['meta'], 'post', $post->ID);
        }

        return '';
    }

    /** Valida e grava campos personalizados. `$meta_type` é 'post' ou 'term'. */
    private static function write_fields(array $fields, array $meta, string $meta_type, int $id): void {
        foreach ($meta as $key => $value) {
            $key = (string) $key;
            if (!isset($fields[$key])) {
                continue; // Só campos declarados podem ser gravados.
            }

            $field = $fields[$key];
            switch ($field['type']) {
                case 'textarea':
                    $value = sanitize_textarea_field((string) $value);
                    break;
                case 'wysiwyg':
                    $value = wp_kses_post((string) $value);
                    break;
                case 'url':
                    $value = esc_url_raw((string) $value);
                    break;
                case 'email':
                    $value = sanitize_email((string) $value);
                    break;
                case 'number':
                    $value = is_numeric($value) ? (string) $value : '';
                    break;
                case 'checkbox':
                    $value = !empty($value) ? 1 : 0;
                    break;
                case 'select':
                    $value = (string) $value;
                    if ($value !== '' && (empty($field['options']) || !array_key_exists($value, $field['options']))) {
                        continue 2;
                    }
                    break;
                case 'single_image':
                    $value = absint($value);
                    if ($value && !wp_attachment_is_image($value)) {
                        continue 2;
                    }
                    break;
                case 'image_advanced':
                    $value = array_values(array_filter(array_map('absint', (array) $value), 'wp_attachment_is_image'));
                    break;
                default:
                    $value = sanitize_text_field((string) $value);
            }

            if (!empty($field['raw'])) {
                // O Meta Box ignora campos que não conhece: estes gravam-se diretamente.
                update_metadata($meta_type, $id, wp_slash($key), wp_slash($value));
                if ($field['ref'] !== '') {
                    update_metadata($meta_type, $id, wp_slash('_' . $key), $field['ref']);
                }
            } elseif (function_exists('rwmb_set_meta')) {
                rwmb_set_meta($id, $key, $value, ['object_type' => $meta_type]);
            } elseif (is_array($value)) {
                delete_metadata($meta_type, $id, $key);
                foreach ($value as $item) {
                    add_metadata($meta_type, $id, $key, $item);
                }
            } else {
                update_metadata($meta_type, $id, $key, $value);
            }
        }
    }

    private static function purge_for_post(int $post_id): void {
        $page = self::request_page();
        self::purge_caches($page['path'] ?? '/', $post_id, $page['url'] ?? (string) get_permalink($post_id));
        if ($page && (int) $page['post_id'] && (int) $page['post_id'] !== $post_id) {
            clean_post_cache((int) $page['post_id']);
        }
    }

    public static function ajax_post_info(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        $post = self::editable_post(isset($_POST['post_id']) ? absint($_POST['post_id']) : 0);
        if (!$post) {
            wp_send_json_error(['message' => 'Sem permissão para editar este conteúdo.'], 403);
        }

        wp_send_json_success(['post' => self::post_payload($post)]);
    }

    public static function ajax_save_post(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        $post = self::editable_post(isset($_POST['post_id']) ? absint($_POST['post_id']) : 0);
        if (!$post) {
            wp_send_json_error(['message' => 'Sem permissão para editar este conteúdo.'], 403);
        }

        $changes = self::read_changes();
        if (!$changes) {
            wp_send_json_error(['message' => 'Nada para salvar.'], 400);
        }

        $update = ['ID' => $post->ID];

        if (array_key_exists('title', $changes) && post_type_supports($post->post_type, 'title')) {
            $update['post_title'] = sanitize_text_field((string) $changes['title']);
        }
        if (array_key_exists('excerpt', $changes) && self::supports_payload($post->post_type)['excerpt']) {
            $update['post_excerpt'] = sanitize_textarea_field((string) $changes['excerpt']);
        }

        if (array_key_exists('content', $changes) && self::supports_payload($post->post_type)['content']) {
            $update['post_content'] = wp_kses_post((string) $changes['content']);
        }

        if (count($update) > 1) {
            $result = wp_update_post(wp_slash($update), true);
            if (is_wp_error($result)) {
                wp_send_json_error(['message' => $result->get_error_message()], 400);
            }
        }

        $error = self::apply_post_extras($post, $changes);
        if ($error) {
            wp_send_json_error(['message' => $error], 400);
        }

        self::purge_for_post($post->ID);

        wp_send_json_success(['post' => self::post_payload(get_post($post->ID))]);
    }

    /* ---------------------------------------------------------------------
     * Listas de posts: criar e enviar para o lixo
     * ------------------------------------------------------------------ */

    public static function ajax_type_info(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        $slug = isset($_POST['post_type']) ? sanitize_key(wp_unslash((string) $_POST['post_type'])) : '';
        $type = self::creatable_type($slug);
        if (!$type) {
            wp_send_json_error(['message' => 'Sem permissão para criar itens deste tipo.'], 403);
        }

        $fields = [];
        foreach (self::post_fields($slug) as $field) {
            $field['value'] = in_array($field['type'], self::GALLERY_TYPES, true) ? [] : ($field['type'] === 'checkbox' ? false : ($field['type'] === 'single_image' ? null : ''));
            $fields[] = $field;
        }

        wp_send_json_success(['type' => [
            'slug'       => $slug,
            'label'      => (string) $type->labels->singular_name,
            'labelPlural'=> (string) $type->labels->name,
            'supports'   => self::supports_payload($slug),
            'fields'     => $fields,
            'blocks'     => self::uses_blocks($slug),
            'canPublish' => current_user_can($type->cap->publish_posts),
        ]]);
    }

    public static function ajax_create_post(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        $slug = isset($_POST['post_type']) ? sanitize_key(wp_unslash((string) $_POST['post_type'])) : '';
        $type = self::creatable_type($slug);
        if (!$type) {
            wp_send_json_error(['message' => 'Sem permissão para criar itens deste tipo.'], 403);
        }

        $changes = self::read_changes();
        $title   = sanitize_text_field((string) ($changes['title'] ?? ''));
        if ($title === '' && post_type_supports($slug, 'title')) {
            wp_send_json_error(['message' => 'Indique um título.'], 400);
        }

        $status = (isset($_POST['status']) && $_POST['status'] === 'publish' && current_user_can($type->cap->publish_posts)) ? 'publish' : 'draft';

        $id = wp_insert_post(wp_slash([
            'post_type'    => $slug,
            'post_status'  => $status,
            'post_title'   => $title,
            'post_excerpt' => self::supports_payload($slug)['excerpt'] ? sanitize_textarea_field((string) ($changes['excerpt'] ?? '')) : '',
            'post_content' => self::supports_payload($slug)['content'] ? wp_kses_post((string) ($changes['content'] ?? '')) : '',
        ]), true);

        if (is_wp_error($id)) {
            wp_send_json_error(['message' => $id->get_error_message()], 400);
        }

        $post  = get_post($id);
        $error = self::apply_post_extras($post, $changes);
        self::purge_for_post((int) $id);

        wp_send_json_success([
            'post'    => self::post_payload(get_post($id)),
            'warning' => $error,
        ]);
    }

    public static function ajax_trash_post(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        $post = self::editable_post(isset($_POST['post_id']) ? absint($_POST['post_id']) : 0);
        if (!$post || !current_user_can('delete_post', $post->ID)) {
            wp_send_json_error(['message' => 'Sem permissão para remover este item.'], 403);
        }

        if (!wp_trash_post($post->ID)) {
            wp_send_json_error(['message' => 'Não foi possível mover para a lixeira.'], 500);
        }

        self::purge_for_post($post->ID);
        wp_send_json_success(['id' => $post->ID]);
    }

    /** Tipos de conteúdo onde o utilizador pode criar itens: só as listas destes tipos têm o botão +. */
    private static function creatable_types(): array {
        $out = [];
        foreach (get_post_types(['show_ui' => true], 'objects') as $slug => $type) {
            // Dos tipos do próprio WordPress só interessam os posts; os CPTs contam mesmo sem página pública.
            if ($slug !== 'post' && $type->_builtin) {
                continue;
            }
            if (!current_user_can($type->cap->create_posts)) {
                continue;
            }
            $out[] = ['slug' => (string) $slug, 'label' => (string) $type->labels->name];
        }
        foreach (get_taxonomies(['show_ui' => true], 'objects') as $slug => $tax) {
            if (self::editable_taxonomy((string) $slug) && current_user_can($tax->cap->edit_terms)) {
                $out[] = ['slug' => self::TAX_PREFIX . $slug, 'label' => (string) $tax->labels->name];
            }
        }
        return $out;
    }

    /* ---------------------------------------------------------------------
     * Termos de taxonomia: categorias, etiquetas e taxonomias dos CPTs
     * ------------------------------------------------------------------ */

    /** Distingue, no JavaScript, uma taxonomia de um tipo de post. */
    const TAX_PREFIX = 'tax:';

    private static function editable_taxonomy(string $slug): ?WP_Taxonomy {
        $tax = get_taxonomy($slug);
        if (!$tax || !$tax->show_ui || ($tax->_builtin && !in_array($slug, ['category', 'post_tag'], true))) {
            return null;
        }
        return $tax;
    }

    private static function term_fields(string $taxonomy): array {
        return self::clean_fields(apply_filters('wn_live_editor_term_fields', self::meta_box_fields($taxonomy, 'term'), $taxonomy))
            + self::visible_fields('term', $taxonomy)['fields'];
    }

    /**
     * Termo (`term_id`) ou taxonomia (`taxonomy`, para criar) do pedido, já com as
     * permissões verificadas. Termina com erro se o utilizador não puder editar.
     *
     * @return array{0: WP_Taxonomy, 1: ?WP_Term}
     */
    private static function request_term(): array {
        $cap  = self::capability();
        $term = null;
        if (!empty($_POST['term_id'])) {
            $term = get_term(absint($_POST['term_id']));
            $term = $term instanceof WP_Term ? $term : null;
            $slug = $term ? $term->taxonomy : '';
        } else {
            $slug = isset($_POST['taxonomy']) ? sanitize_key(wp_unslash((string) $_POST['taxonomy'])) : '';
        }

        $tax     = $slug !== '' ? self::editable_taxonomy($slug) : null;
        $allowed = $tax && is_user_logged_in() && ($cap === '' || current_user_can($cap))
            && ($term ? current_user_can('edit_term', $term->term_id) : current_user_can($tax->cap->edit_terms));
        if (!$allowed) {
            wp_send_json_error(['message' => 'Sem permissão para editar este conteúdo.'], 403);
        }

        return [$tax, $term];
    }

    /** Mesmo formato dos posts: nome como título e descrição como resumo. */
    private static function term_payload(WP_Taxonomy $tax, ?WP_Term $term): array {
        return [
            'id'           => $term ? $term->term_id : 0,
            'taxonomy'     => $tax->name,
            'title'        => $term ? html_entity_decode($term->name, ENT_QUOTES, 'UTF-8') : '',
            'excerpt'      => $term ? (string) $term->description : '',
            'supports'     => ['title' => true, 'excerpt' => true, 'thumbnail' => false],
            'fields'       => self::field_values(self::term_fields($tax->name), 'term', $term ? $term->term_id : 0),
            'editLink'     => $term ? (string) get_edit_term_link($term->term_id, $tax->name) : '',
        ];
    }

    public static function ajax_term_info(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        [$tax, $term] = self::request_term();
        wp_send_json_success(['term' => self::term_payload($tax, $term)]);
    }

    /** Grava um termo existente ou, sem `term_id`, cria um novo. */
    public static function ajax_save_term(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        [$tax, $term] = self::request_term();
        $changes = self::read_changes();

        $args = [];
        if (array_key_exists('title', $changes)) {
            $args['name'] = sanitize_text_field((string) $changes['title']);
        }
        if (array_key_exists('excerpt', $changes)) {
            $args['description'] = wp_kses_post((string) $changes['excerpt']);
        }
        if ((!$term || isset($args['name'])) && ($args['name'] ?? '') === '') {
            wp_send_json_error(['message' => 'Escreva um nome.'], 400);
        }

        $id = $term ? $term->term_id : 0;
        if (!$term) {
            $result = wp_insert_term(wp_slash($args['name']), $tax->name, wp_slash($args));
        } else {
            $result = $args ? wp_update_term($id, $tax->name, wp_slash($args)) : ['term_id' => $id];
        }
        if (is_wp_error($result)) {
            wp_send_json_error(['message' => $result->get_error_message()], 400);
        }
        $id = (int) $result['term_id'];

        if (!empty($changes['meta']) && is_array($changes['meta'])) {
            self::write_fields(self::term_fields($tax->name), $changes['meta'], 'term', $id);
        }

        $page = self::request_page();
        self::purge_caches($page['path'] ?? '/', (int) ($page['post_id'] ?? 0), $page['url'] ?? home_url('/'));

        wp_send_json_success(['term' => self::term_payload($tax, get_term($id, $tax->name))]);
    }

    /* ---------------------------------------------------------------------
     * Painel da imagem: descobrir em que campo está a imagem clicada e trocá-la
     * ------------------------------------------------------------------ */

    /** Metadados que podem ter imagens mas não são do conteúdo (WordPress, SEO, construtores). */
    private const IMAGE_SKIP = '/^_(wp_|edit_|oembed|thumbnail_id$|menu_item)|yoast|rank_math|aioseo|seopress|elementor|facebook|twitter|opengraph|og_image/i';

    /** Nomes de campo que indicam uma imagem. Só se usa quando o campo está vazio. */
    private const IMAGE_NAME = '/(^|[_-])(imagem|image|img|foto|photo|picture|banner|capa|cover|icone?|thumb|thumbnail|miniatura|hero|fundo|background|bg)([_-]|\d|$)/i';

    /** Nome do ficheiro sem tamanho nem extensão. Igual a imageName() do runtime. */
    private static function image_name(string $url): string {
        $name = strtolower(rawurldecode(basename((string) preg_replace('/[?#].*$/', '', $url))));
        $name = (string) preg_replace('/(\.(jpe?g|png|gif|webp|avif|svg))+$/', '', $name);
        return (string) preg_replace('/-(scaled|\d+x\d+)$/', '', $name);
    }

    /** Como um valor guarda uma imagem: 'id', 'url' ou '' se não for uma imagem. */
    private static function image_store(string $value): string {
        if (ctype_digit($value)) {
            return (int) $value > 0 && wp_attachment_is_image((int) $value) ? 'id' : '';
        }
        return preg_match('~^(https?:)?/[^\s<>"]+\.(jpe?g|png|gif|webp|avif|svg)(\?\S*)?$~i', $value) ? 'url' : '';
    }

    /** Uma entrada da lista de campos de imagem. `$value` é o ID ou o endereço guardado. */
    private static function image_entry(string $key, string $label, string $store, string $value, array $extra = []): array {
        $id  = $store === 'id' ? (int) $value : 0;
        $url = $id ? (string) wp_get_attachment_image_url($id, 'large') : ($store === 'url' ? $value : '');
        return $extra + [
            'key'   => $key,
            'label' => $label,
            'store' => $store,
            'value' => $url === '' ? '' : $value,
            'url'   => $url,
            'alt'   => $id ? (string) get_post_meta($id, '_wp_attachment_image_alt', true) : '',
            'name'  => $url === '' ? '' : self::image_name($id ? ((string) get_post_meta($id, '_wp_attached_file', true) ?: $url) : $url),
        ];
    }

    /**
     * Todos os campos de imagem de um post ou termo, preenchidos e vazios.
     *
     * Além dos campos declarados, lê os metadados guardados: um campo criado com ACF
     * ou com código do tema reconhece-se pelo valor. Um campo vazio só entra quando se
     * sabe como é gravado (ID ou endereço), pelo plugin que o criou ou por outro item.
     *
     * @param WP_Post|WP_Term $object
     */
    private static function image_fields($object): array {
        $is_post = $object instanceof WP_Post;
        $type    = $is_post ? 'post' : 'term';
        $id      = $is_post ? (int) $object->ID : (int) $object->term_id;
        $entries = [];
        $seen    = [];

        foreach ($is_post ? self::post_fields($object) : self::term_fields($object->taxonomy) as $field) {
            if (!in_array($field['type'], ['single_image', 'image_advanced'], true)) {
                continue;
            }
            $seen[$field['id']] = true;
            $values = array_filter(array_map('absint', (array) get_metadata($type, $id, $field['id'], false)), 'wp_attachment_is_image');
            foreach ($values ?: [0] as $value) {
                $entries[] = self::image_entry('meta:' . $field['id'], $field['name'], 'id', (string) $value, ['field' => $field]);
            }
        }

        $known = self::known_image_fields($object, $type, $id);
        $meta  = get_metadata($type, $id);
        $meta  = is_array($meta) ? $meta : [];
        foreach ($meta as $key => $values) {
            $key = (string) $key;
            if (isset($seen[$key]) || preg_match(self::IMAGE_SKIP, $key)) {
                continue;
            }
            foreach ((array) $values as $value) {
                $store = is_string($value) ? self::image_store($value) : '';
                if ($store !== '') {
                    $seen[$key] = true;
                    $entries[]  = self::image_entry('raw:' . $key, $known[$key]['label'] ?? self::image_label($key), $store, $value, ['ref' => $known[$key]['ref'] ?? '']);
                }
            }
        }

        // Vazios: só se não houver lá nada que não se reconheça.
        foreach ($known + self::sibling_image_fields($object, $known) as $key => $field) {
            $key = (string) $key;
            if (!isset($seen[$key]) && $field['store'] !== '' && implode('', array_filter($meta[$key] ?? [], 'is_string')) === '') {
                $entries[] = self::image_entry('raw:' . $key, $field['label'], $field['store'], '', ['ref' => $field['ref']]);
            }
        }

        if ($is_post && self::supports_payload($object->post_type)['thumbnail']) {
            $entries[] = self::image_entry('thumbnail', 'Imagem destacada', 'id', (string) (int) get_post_thumbnail_id($id));
        }

        return $entries;
    }

    private static function image_label(string $key): string {
        return ucfirst(trim((string) preg_replace('/[_-]+/', ' ', $key)));
    }

    /** Campos de imagem que o ACF ou o Meta Box conhecem, por chave do metadado. */
    private static function known_image_fields($object, string $type, int $id): array {
        $fields = [];

        if (function_exists('acf_get_field_groups') && function_exists('acf_get_fields')) {
            $groups = acf_get_field_groups($type === 'post' ? ['post_id' => $id, 'post_type' => $object->post_type] : ['taxonomy' => $object->taxonomy]);
            $walk   = static function ($list, string $prefix) use (&$walk, &$fields): void {
                foreach (is_array($list) ? $list : [] as $field) {
                    $name = $prefix . ($field['name'] ?? '');
                    if (($field['type'] ?? '') === 'image') {
                        $fields[$name] = ['label' => (string) ($field['label'] ?: $name), 'store' => 'id', 'ref' => (string) $field['key']];
                    } elseif (($field['type'] ?? '') === 'group') {
                        $walk($field['sub_fields'] ?? [], $name . '_');
                    }
                }
            };
            foreach (is_array($groups) ? $groups : [] as $group) {
                $walk(acf_get_fields($group), '');
            }
        }

        if (function_exists('rwmb_get_object_fields')) {
            $mb = rwmb_get_object_fields($type === 'post' ? $id : $object->taxonomy, $type);
            foreach (is_array($mb) ? $mb : [] as $field) {
                $store = ['file_input' => 'url', 'image' => 'id', 'plupload_image' => 'id', 'thickbox_image' => 'id'][$field['type'] ?? ''] ?? '';
                if ($store !== '' && !empty($field['id'])) {
                    // O file_input também serve para outros ficheiros: vazio, só com nome de imagem.
                    $usable = empty($field['clone']) && ($store === 'id' || preg_match(self::IMAGE_NAME, (string) $field['id']));
                    $fields[(string) $field['id']] = ['label' => (string) (($field['name'] ?? '') ?: $field['id']), 'store' => $usable ? $store : '', 'ref' => ''];
                }
            }
        }

        return $fields;
    }

    /**
     * Campos de imagem usados por outros itens do mesmo tipo. É a única pista para um
     * campo criado com código do tema que está vazio neste item.
     */
    private static function sibling_image_fields($object, array $known): array {
        global $wpdb;

        if ($object instanceof WP_Post) {
            $from = "{$wpdb->postmeta} m INNER JOIN {$wpdb->posts} o ON o.ID = m.post_id WHERE o.post_type = %s";
            $kind = $object->post_type;
            $registered = get_registered_meta_keys('post', $kind) + get_registered_meta_keys('post');
        } else {
            $from = "{$wpdb->termmeta} m INNER JOIN {$wpdb->term_taxonomy} o ON o.term_id = m.term_id WHERE o.taxonomy = %s";
            $kind = $object->taxonomy;
            $registered = get_registered_meta_keys('term', $kind) + get_registered_meta_keys('term');
        }

        $keys   = (array) $wpdb->get_col($wpdb->prepare("SELECT DISTINCT m.meta_key FROM $from LIMIT 1000", $kind));
        $fields = [];
        foreach (array_unique(array_merge($keys, array_keys($registered))) as $key) {
            $key = (string) $key;
            // "_nome" com valor "field_…" é a referência interna do ACF para o campo "nome".
            if (isset($known[$key]) || !preg_match(self::IMAGE_NAME, $key) || preg_match(self::IMAGE_SKIP, $key) || preg_match('/galer|alt$|size|position/i', $key)) {
                continue;
            }
            $store   = '';
            $samples = (array) $wpdb->get_col($wpdb->prepare("SELECT m.meta_value FROM $from AND m.meta_key = %s AND m.meta_value <> '' ORDER BY m.meta_id DESC LIMIT 5", $kind, $key));
            foreach ($samples as $sample) {
                $store = $store ?: self::image_store((string) $sample);
            }
            if ($store === '' && !$samples) {
                if (preg_match('/[_-]id$/i', $key) || ($registered[$key]['type'] ?? '') === 'integer') {
                    $store = 'id';
                } elseif (preg_match('/[_-](url|src)$/i', $key)) {
                    $store = 'url';
                }
            }
            if ($store !== '') {
                $fields[$key] = ['label' => self::image_label($key), 'store' => $store, 'ref' => ''];
            }
        }

        return $fields;
    }

    /** Post ou termo dono da imagem, com as permissões verificadas. */
    private static function request_image_owner() {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        if (!empty($_POST['term_id'])) {
            return self::request_term()[1];
        }
        $post = self::editable_post(isset($_POST['post_id']) ? absint($_POST['post_id']) : 0);
        if (!$post) {
            wp_send_json_error(['message' => 'Sem permissão para editar este conteúdo.'], 403);
        }
        return $post;
    }

    /**
     * Onde se pode gravar a imagem clicada: os campos que têm essa imagem e os vazios.
     * `urls` são os endereços da imagem; sem eles, só os vazios.
     */
    public static function ajax_image_info(): void {
        $object = self::request_image_owner();

        $urls  = json_decode(wp_unslash((string) ($_POST['urls'] ?? '[]')), true);
        $names = array_filter(array_map([__CLASS__, 'image_name'], array_filter(is_array($urls) ? $urls : [], 'is_string')));
        $hints = [
            '/card|cart[aã]o|miniatura|thumb|list|grid|grelha/iu',
            '/banner|hero|capa|cover|fundo|background|topo|cabe[cç]alho|header/iu',
        ];
        [$here, $elsewhere] = ($_POST['place'] ?? '') === 'card' ? $hints : array_reverse($hints);

        // Primeiro os campos com nome a condizer com o sítio; os de outro sítio e as galerias no fim.
        $fields = self::image_fields($object);
        $rank   = static function (array $entry) use ($here, $elsewhere): int {
            if (($entry['field']['type'] ?? '') === 'image_advanced') {
                return 4;
            }
            if ($entry['key'] === 'thumbnail') {
                return 2;
            }
            $name = $entry['key'] . ' ' . $entry['label'];
            return preg_match($here, $name) ? 0 : (preg_match($elsewhere, $name) ? 3 : 1);
        };
        usort($fields, static function ($a, $b) use ($rank) {
            return $rank($a) <=> $rank($b);
        });

        $found = [];
        $empty = [];
        foreach ($fields as $entry) {
            $public = array_intersect_key($entry, array_flip(['key', 'label', 'value', 'url', 'alt']));
            if ($entry['name'] !== '' && in_array($entry['name'], $names, true)) {
                $found[] = $public;
            } elseif ($entry['value'] === '') {
                $empty[] = $public;
            }
        }

        $is_post = $object instanceof WP_Post;
        wp_send_json_success([
            'title'    => html_entity_decode(wp_strip_all_tags($is_post ? $object->post_title : $object->name), ENT_QUOTES, 'UTF-8'),
            'editLink' => (string) ($is_post ? get_edit_post_link($object->ID, 'raw') : get_edit_term_link($object->term_id, $object->taxonomy)),
            'found'    => $found,
            'empty'    => $empty,
        ]);
    }

    /** Troca (`image`) ou remove (`image` = 0) a imagem de um campo, ou só muda o texto alternativo. */
    public static function ajax_save_image(): void {
        $object = self::request_image_owner();
        $key    = wp_unslash((string) ($_POST['key'] ?? ''));
        $value  = wp_unslash((string) ($_POST['value'] ?? ''));
        $new    = isset($_POST['image']) ? absint($_POST['image']) : null;

        $entry = null;
        foreach (self::image_fields($object) as $candidate) {
            if ($candidate['key'] === $key && $candidate['value'] === $value) {
                $entry = $candidate;
                break;
            }
        }
        if (!$entry) {
            wp_send_json_error(['message' => 'Esta imagem mudou entretanto. Recarregue a página e tente de novo.'], 409);
        }
        if ($new && !wp_attachment_is_image($new)) {
            wp_send_json_error(['message' => 'Escolha um ficheiro de imagem.'], 400);
        }

        if ($new !== null) {
            self::write_image($object, $entry, $new);
        }
        if (isset($_POST['alt']) && $entry['store'] === 'id') {
            $image = $new ?: (int) $entry['value'];
            if (!$image || !current_user_can('edit_post', $image)) {
                wp_send_json_error(['message' => 'Sem permissão para mudar o texto desta imagem.'], 403);
            }
            update_post_meta($image, '_wp_attachment_image_alt', wp_slash(sanitize_text_field(wp_unslash((string) $_POST['alt']))));
        }

        if ($object instanceof WP_Post) {
            self::purge_for_post($object->ID);
        } else {
            $page = self::request_page();
            self::purge_caches($page['path'] ?? '/', (int) ($page['post_id'] ?? 0), $page['url'] ?? home_url('/'));
        }
        wp_send_json_success(['saved' => true]);
    }

    private static function write_image($object, array $entry, int $new): void {
        $type = $object instanceof WP_Post ? 'post' : 'term';
        $id   = $type === 'post' ? (int) $object->ID : (int) $object->term_id;

        if ($entry['key'] === 'thumbnail') {
            if ($new) {
                set_post_thumbnail($id, $new);
            } else {
                delete_post_thumbnail($id);
            }
            return;
        }

        if (isset($entry['field'])) {
            $field = $entry['field'];
            $value = $new;
            if ($field['type'] === 'image_advanced') {
                // Numa galeria muda só a imagem clicada; as outras ficam no mesmo lugar.
                $ids   = array_map('absint', (array) get_metadata($type, $id, $field['id'], false));
                $at    = array_search((int) $entry['value'], $ids, true);
                $value = $at === false ? array_merge($ids, [$new]) : array_replace($ids, [$at => $new]);
            }
            self::write_fields([$field['id'] => $field], [$field['id'] => $value], $type, $id);
            return;
        }

        $key   = substr($entry['key'], 4);
        $value = !$new ? '' : ($entry['store'] === 'id' ? (string) $new : (string) wp_get_attachment_url($new));
        // O valor anterior limita a troca a essa linha, se o campo tiver várias.
        update_metadata($type, $id, wp_slash($key), wp_slash($value), $entry['value']);
        if ($entry['ref'] !== '') {
            update_metadata($type, $id, wp_slash('_' . $key), $entry['ref']);
        }
    }

    /**
     * Converte URLs (links dos cartões) nos posts correspondentes.
     * Permite reconhecer listas de CPT em temas que não usam post_class().
     */
    public static function ajax_resolve_urls(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        $cap = self::capability();
        if (!is_user_logged_in() || ($cap !== '' && !current_user_can($cap))) {
            wp_send_json_error(['message' => 'Sem permissão.'], 403);
        }

        $urls = isset($_POST['urls']) ? json_decode(wp_unslash((string) $_POST['urls']), true) : [];
        if (!is_array($urls)) {
            $urls = [];
        }
        $urls = array_slice(array_values(array_unique(array_filter($urls, 'is_string'))), 0, 100);

        $home = wp_parse_url(home_url('/'), PHP_URL_HOST);
        $map  = [];

        foreach ($urls as $url) {
            $url = esc_url_raw($url);
            if (!$url || strcasecmp((string) wp_parse_url($url, PHP_URL_HOST), (string) $home) !== 0) {
                continue;
            }
            $id = (int) url_to_postid($url);
            if (!$id) {
                continue;
            }
            $post = self::editable_post($id);
            if ($post) {
                $map[$url] = ['id' => $post->ID, 'type' => $post->post_type];
            }
        }

        wp_send_json_success(['map' => (object) $map]);
    }

    /* ---------------------------------------------------------------------
     * Sanitização do HTML editado
     * ------------------------------------------------------------------ */

    private static function sanitize_fragment(string $html): string {
        $html = trim($html);
        if ($html === '') {
            return '';
        }

        if (!preg_match('//u', $html)) {
            return '';
        }

        if (!class_exists('DOMDocument')) {
            return wp_kses_post($html);
        }

        $previous = libxml_use_internal_errors(true);
        $doc      = new DOMDocument('1.0', 'UTF-8');

        $wrapped = '<!DOCTYPE html><html><head>'
            . '<meta http-equiv="Content-Type" content="text/html; charset=utf-8">'
            . '</head><body><div id="wn-le-root">' . $html . '</div></body></html>';

        $loaded = $doc->loadHTML($wrapped, LIBXML_NONET | LIBXML_HTML_NODEFDTD);
        libxml_clear_errors();
        libxml_use_internal_errors($previous);

        if (!$loaded) {
            return '';
        }

        $root = $doc->getElementById('wn-le-root');
        if (!$root) {
            return '';
        }

        $xpath = new DOMXPath($doc);

        // Elementos que nunca devem ser guardados.
        foreach (['script', 'iframe', 'object', 'embed', 'base', 'meta', 'link', 'noscript', 'template'] as $tag) {
            $nodes = $xpath->query('.//*[local-name()="' . $tag . '"]', $root);
            if (!$nodes) {
                continue;
            }
            for ($i = $nodes->length - 1; $i >= 0; $i--) {
                $node = $nodes->item($i);
                if ($node && $node->parentNode) {
                    $node->parentNode->removeChild($node);
                }
            }
        }

        // Atributos perigosos.
        $nodes = $xpath->query('.//*', $root);
        if ($nodes) {
            foreach ($nodes as $node) {
                if (!$node->attributes) {
                    continue;
                }

                for ($i = $node->attributes->length - 1; $i >= 0; $i--) {
                    $attr = $node->attributes->item($i);
                    if (!$attr) {
                        continue;
                    }

                    $name  = strtolower($attr->name);
                    $value = (string) $attr->value;

                    if (strpos($name, 'on') === 0 || in_array($name, ['srcdoc', 'formaction', 'ping'], true)) {
                        $node->removeAttribute($attr->name);
                        continue;
                    }

                    if (in_array($name, ['href', 'src', 'xlink:href', 'action', 'poster'], true)) {
                        $decoded = trim(html_entity_decode($value, ENT_QUOTES, 'UTF-8'));
                        if (preg_match('/^\s*(?:javascript|vbscript|data:text\/html|data:image\/svg\+xml)/i', $decoded)) {
                            $node->removeAttribute($attr->name);
                        }
                        continue;
                    }

                    if ($name === 'style' && preg_match('/(?:expression\s*\(|javascript:|behavior\s*:)/i', $value)) {
                        $node->removeAttribute('style');
                    }
                }
            }
        }

        $out = '';
        foreach ($root->childNodes as $child) {
            $out .= $doc->saveHTML($child);
        }

        return trim($out);
    }
}
