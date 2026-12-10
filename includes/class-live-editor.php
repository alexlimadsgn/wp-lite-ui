<?php
/**
 * Editor ao vivo no front-end.
 *
 * Usuários autorizados veem um botão de lápis flutuante, selecionam qualquer
 * elemento da página e editam o HTML diretamente. As alterações são guardadas
 * numa tabela própria e reaplicadas automaticamente em cada carregamento.
 */

defined('ABSPATH') || exit;

class WP_Admin_UI_Live_Editor {

    const DB_VERSION            = '1.0.0';
    const TABLE_SUFFIX          = 'wn_live_edits';
    const NONCE_ACTION          = 'wn_live_editor';
    const MAX_HTML_BYTES        = 500000;
    const MAX_PATCHES_PER_PAGE  = 300;

    public static function init(): void {
        add_action('init', [__CLASS__, 'maybe_install_table'], 5);
        add_action('wp_enqueue_scripts', [__CLASS__, 'enqueue'], 20);

        add_action('wp_ajax_wn_le_save', [__CLASS__, 'ajax_save']);
        add_action('wp_ajax_wn_le_delete', [__CLASS__, 'ajax_delete']);
        add_action('wp_ajax_wn_le_list', [__CLASS__, 'ajax_list']);
        add_action('wp_ajax_wn_le_set_alt', [__CLASS__, 'ajax_set_alt']);
        add_action('wp_ajax_wn_le_post_info', [__CLASS__, 'ajax_post_info']);
        add_action('wp_ajax_wn_le_save_post', [__CLASS__, 'ajax_save_post']);
        add_action('wp_ajax_wn_le_type_info', [__CLASS__, 'ajax_type_info']);
        add_action('wp_ajax_wn_le_create_post', [__CLASS__, 'ajax_create_post']);
        add_action('wp_ajax_wn_le_trash_post', [__CLASS__, 'ajax_trash_post']);
        add_action('wp_ajax_wn_le_reorder', [__CLASS__, 'ajax_reorder']);
        add_action('wp_ajax_wn_le_resolve_urls', [__CLASS__, 'ajax_resolve_urls']);
        add_action('wp_ajax_wn_le_save_css', [__CLASS__, 'ajax_save_css']);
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

        if ($patches) {
            wp_enqueue_script(
                'wn-le-runtime',
                WP_ADMIN_UI_URL . 'assets/live-editor-runtime.js',
                [],
                WP_ADMIN_UI_ASSET_VER,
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
            WP_ADMIN_UI_URL . 'assets/live-editor.css',
            [],
            WP_ADMIN_UI_ASSET_VER
        );

        // Biblioteca de Média do WordPress para trocar imagens no painel.
        if (current_user_can('upload_files')) {
            wp_enqueue_media();
        }

        $deps = $patches ? ['wn-le-runtime'] : [];

        wp_enqueue_script(
            'wn-le',
            WP_ADMIN_UI_URL . 'assets/live-editor.js',
            $deps,
            WP_ADMIN_UI_ASSET_VER,
            true
        );

        wp_localize_script('wn-le', 'WN_LE', [
            'ajaxUrl'  => admin_url('admin-ajax.php'),
            'nonce'    => wp_create_nonce(self::NONCE_ACTION),
            'pagePath' => $path,
            'pageUrl'  => self::current_page_url(),
            'postId'   => is_singular() ? (int) get_queried_object_id() : 0,
            'canEdit'  => true,
            'canMedia' => current_user_can('upload_files'),
            'searchUrl' => rest_url('wp/v2/search'),
            'postTypes' => self::creatable_types(),
            // Envio direto de ficheiros (arrastar para a dropzone) pela API REST de média.
            'mediaUrl'  => current_user_can('upload_files') ? rest_url('wp/v2/media') : '',
            'maxUpload' => (int) wp_max_upload_size(),
            // Monaco incluído no plugin (módulo editor-monaco), carregado só ao abrir o separador HTML.
            'monacoPath' => file_exists(WP_ADMIN_UI_DIR . 'editor-monaco/assets/vendor/monaco/vs/loader.js')
                ? WP_ADMIN_UI_URL . 'editor-monaco/assets/vendor/monaco/vs'
                : '',
            'restNonce' => wp_create_nonce('wp_rest'),
            // Aba Style: regras geridas pelo editor dentro do "CSS adicional" do tema.
            'canCss'    => current_user_can('edit_css'),
            'cssRules'  => (object) self::css_rules(),
            'patches'  => array_map([__CLASS__, 'patch_for_editor'], $patches),
            // Single de um CPT/post: permite gravar edições para todos os singles do tipo.
            'template' => ($tpl_type !== '' && self::can_edit_template($tpl_type)) ? [
                'type'  => $tpl_type,
                'label' => (string) get_post_type_object($tpl_type)->labels->singular_name,
                'title' => (string) get_the_title($qid),
            ] : null,
            'strings'  => [
                'edit'        => 'Editar página',
                'exit'        => 'Sair do modo de edição',
                'title'       => 'Editar elemento',
                'save'        => 'Salvar',
                'saving'      => 'Salvando...',
                'cancel'      => 'Cancelar',
                'revert'      => 'Reverter edição',
                'close'       => 'Fechar',
                'saved'       => 'Alterações salvas.',
                'reverted'    => 'Edição revertida.',
                'discard'     => 'Descartar as alterações não salvas?',
                'dirty'       => 'Alterações não salvas',
                'original'    => 'Original',
                'edited'      => 'Editado',
                'selectFirst' => 'Clique em qualquer elemento da página para editar o HTML.',
            ],
        ]);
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
     * Consulta e cache
     * ------------------------------------------------------------------ */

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

    private static function is_valid_selector(string $selector): bool {
        if ($selector === '' || strlen($selector) > 2000) {
            return false;
        }
        if (strpos($selector, '<') !== false || strpos($selector, "\n") !== false) {
            return false;
        }

        return (bool) preg_match(
            '/^body(?:\s*>\s*(?:[a-z][a-z0-9-]*(?::nth-of-type\(\d{1,6}\))?|#[A-Za-z][A-Za-z0-9_-]*))+$/',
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

    /**
     * Atualiza o texto alternativo do anexo real (wp-image-ID), para que o alt
     * editado no front valha em todo o site e não só no patch desta página.
     */
    public static function ajax_set_alt(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        if (!is_user_logged_in() || !self::user_can_edit()) {
            wp_send_json_error(['message' => 'Sem permissão.'], 403);
        }

        $id  = isset($_POST['id']) ? absint($_POST['id']) : 0;
        $alt = isset($_POST['alt']) ? sanitize_text_field(wp_unslash((string) $_POST['alt'])) : '';

        if (!$id || get_post_type($id) !== 'attachment' || !wp_attachment_is_image($id)) {
            wp_send_json_error(['message' => 'Imagem inválida.'], 400);
        }

        if (!current_user_can('edit_post', $id)) {
            wp_send_json_error(['message' => 'Sem permissão para editar esta imagem.'], 403);
        }

        update_post_meta($id, '_wp_attachment_image_alt', $alt);

        wp_send_json_success(['id' => $id, 'alt' => $alt]);
    }

    /* ---------------------------------------------------------------------
     * Dados reais do post (fase 2): título, resumo, imagem destacada e
     * campos Meta Box, gravados no próprio post em vez de num patch de HTML.
     * ------------------------------------------------------------------ */

    /** Tipos de campo do Meta Box que o painel sabe editar. */
    private const FIELD_TYPES = ['text', 'textarea', 'wysiwyg', 'url', 'email', 'number', 'select', 'checkbox', 'single_image', 'image_advanced'];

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
        $fields = [];

        if (function_exists('rwmb_get_object_fields')) {
            $mb = rwmb_get_object_fields($object instanceof WP_Post ? $object->ID : (string) $object, 'post');
            if (is_array($mb)) {
                foreach ($mb as $field) {
                    if (!is_array($field) || empty($field['id']) || empty($field['type'])) {
                        continue;
                    }
                    $type = (string) $field['type'];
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

        $fields = apply_filters('wn_live_editor_post_fields', $fields, $object);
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

    private static function supports_payload(string $post_type): array {
        return [
            'title'     => post_type_supports($post_type, 'title'),
            'excerpt'   => post_type_supports($post_type, 'excerpt'),
            'thumbnail' => post_type_supports($post_type, 'thumbnail') && current_theme_supports('post-thumbnails'),
        ];
    }

    private static function post_payload(WP_Post $post): array {
        $type   = get_post_type_object($post->post_type);
        $fields = [];

        foreach (self::post_fields($post) as $field) {
            if (in_array($field['type'], self::GALLERY_TYPES, true)) {
                $ids = array_filter(array_map('absint', (array) get_post_meta($post->ID, $field['id'], false)));
                $value = array_values(array_filter(array_map([__CLASS__, 'image_payload'], $ids)));
            } else {
                $raw = get_post_meta($post->ID, $field['id'], true);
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

        return [
            'id'        => $post->ID,
            'type'      => $post->post_type,
            'typeLabel' => $type ? (string) $type->labels->singular_name : $post->post_type,
            'status'    => $post->post_status,
            'title'     => (string) $post->post_title,
            'excerpt'   => (string) $post->post_excerpt,
            'supports'  => self::supports_payload($post->post_type),
            'thumbnail' => self::image_payload((int) get_post_thumbnail_id($post->ID)),
            'fields'    => $fields,
            'editLink'  => (string) get_edit_post_link($post->ID, 'raw'),
            'canDelete' => current_user_can('delete_post', $post->ID),
        ];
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

        if (empty($changes['meta']) || !is_array($changes['meta'])) {
            return '';
        }

        $fields = self::post_fields($post);

        foreach ($changes['meta'] as $key => $value) {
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

            if (function_exists('rwmb_set_meta')) {
                rwmb_set_meta($post->ID, $key, $value);
            } elseif (is_array($value)) {
                delete_post_meta($post->ID, $key);
                foreach ($value as $item) {
                    add_post_meta($post->ID, $key, $item);
                }
            } else {
                update_post_meta($post->ID, $key, $value);
            }
        }

        return '';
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
        if (array_key_exists('excerpt', $changes) && post_type_supports($post->post_type, 'excerpt')) {
            $update['post_excerpt'] = sanitize_textarea_field((string) $changes['excerpt']);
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
     * Fase 3: listas de posts (criar, enviar para a lixeira, reordenar)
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
            'post_excerpt' => post_type_supports($slug, 'excerpt') ? sanitize_textarea_field((string) ($changes['excerpt'] ?? '')) : '',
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

    /** Tipos de conteúdo públicos onde o utilizador pode criar itens (para a escolha manual de lista). */
    private static function creatable_types(): array {
        $out = [];
        foreach (get_post_types(['show_ui' => true], 'objects') as $slug => $type) {
            if ($slug === 'attachment' || (!$type->public && !$type->publicly_queryable)) {
                continue;
            }
            if (!current_user_can($type->cap->create_posts)) {
                continue;
            }
            $out[] = ['slug' => (string) $slug, 'label' => (string) $type->labels->name];
        }
        return $out;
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

    /* ── Aba Style: regras no "CSS adicional" (Personalizar) ─────────── */

    const CSS_START = '/* wp-lite-ui:start — gerado pelo Live Editor; edite pelo editor visual */';
    const CSS_END   = '/* wp-lite-ui:end */';

    /** Regras do editor para o tema ativo: [seletor => [propriedade => valor]]. */
    private static function css_rules(): array {
        $rules = get_option('wn_le_css_rules_' . get_stylesheet(), []);
        return is_array($rules) ? $rules : [];
    }

    private static function valid_css_selector(string $sel): bool {
        return $sel !== '' && strlen($sel) <= 300 && !preg_match('/[{}<;@\\\\]|\/\*/', $sel);
    }

    private static function clean_css_value(string $value): ?string {
        $value = trim(preg_replace('/\s+/', ' ', $value));
        if (strlen($value) > 500 || preg_match('/[{};<>\\\\]|\/\*|expression\s*\(|javascript:|@import/i', $value)) {
            return null;
        }
        return $value;
    }

    /** Escreve o bloco do editor no CSS adicional, mantendo o CSS escrito à mão. */
    private static function write_css_block(array $rules): bool {
        $css = '';
        foreach ($rules as $selector => $props) {
            if (!$props) {
                continue;
            }
            // :root aumenta a especificidade o suficiente para vencer a maioria das regras do tema.
            $out = preg_match('/^(html|body|:root)\b/i', $selector) ? $selector : ':root ' . str_replace(',', ', :root ', $selector);
            $css .= $out . " {\n";
            foreach ($props as $prop => $value) {
                $css .= '    ' . $prop . ': ' . $value . ";\n";
            }
            $css .= "}\n";
        }

        $current = (string) wp_get_custom_css();
        $pattern = '/\s*' . preg_quote(self::CSS_START, '/') . '.*?' . preg_quote(self::CSS_END, '/') . '\s*/s';
        $manual  = trim(preg_replace($pattern, "\n", $current));
        $block   = $css !== '' ? self::CSS_START . "\n" . $css . self::CSS_END : '';
        $next    = trim($manual . ($manual !== '' && $block !== '' ? "\n\n" : '') . $block);

        $result = wp_update_custom_css_post($next);
        return !is_wp_error($result);
    }

    public static function ajax_save_css(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        $cap = self::capability();
        if (!is_user_logged_in() || ($cap !== '' && !current_user_can($cap)) || !current_user_can('edit_css')) {
            wp_send_json_error(['message' => 'Sem permissão para editar o CSS do site.'], 403);
        }

        $selector = isset($_POST['selector']) ? trim(wp_unslash((string) $_POST['selector'])) : '';
        if (!self::valid_css_selector($selector)) {
            wp_send_json_error(['message' => 'Seletor CSS inválido.'], 400);
        }

        $props = isset($_POST['props']) ? json_decode(wp_unslash((string) $_POST['props']), true) : null;
        if (!is_array($props)) {
            wp_send_json_error(['message' => 'Propriedades inválidas.'], 400);
        }

        $rules   = self::css_rules();
        $current = isset($rules[$selector]) && is_array($rules[$selector]) ? $rules[$selector] : [];

        foreach ($props as $prop => $value) {
            $prop = strtolower((string) $prop);
            if (!preg_match('/^-?[a-z][a-z-]{0,40}$/', $prop)) {
                continue;
            }
            $value = is_string($value) ? self::clean_css_value($value) : '';
            if ($value === null) {
                wp_send_json_error(['message' => 'Valor inválido em ' . $prop . '.'], 400);
            }
            if ($value === '') {
                unset($current[$prop]);
            } else {
                $current[$prop] = $value;
            }
        }

        if ($current) {
            $rules[$selector] = $current;
        } else {
            unset($rules[$selector]);
        }

        update_option('wn_le_css_rules_' . get_stylesheet(), $rules, false);
        if (!self::write_css_block($rules)) {
            wp_send_json_error(['message' => 'Não foi possível gravar o CSS adicional.'], 500);
        }

        wp_send_json_success(['rules' => (object) $rules]);
    }

    public static function ajax_reorder(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        $ids = isset($_POST['ids']) ? array_map('absint', explode(',', (string) wp_unslash($_POST['ids']))) : [];
        $ids = array_values(array_filter($ids));
        if (!$ids || count($ids) > 200) {
            wp_send_json_error(['message' => 'Ordem inválida.'], 400);
        }

        foreach ($ids as $id) {
            if (!self::editable_post($id)) {
                wp_send_json_error(['message' => 'Sem permissão para reordenar todos os itens.'], 403);
            }
        }

        foreach ($ids as $index => $id) {
            wp_update_post(['ID' => $id, 'menu_order' => $index]);
        }

        self::purge_for_post($ids[0]);
        wp_send_json_success(['ids' => $ids]);
    }

    public static function ajax_list(): void {
        check_ajax_referer(self::NONCE_ACTION, 'nonce');

        if (!is_user_logged_in()) {
            wp_send_json_error(['message' => 'Sessão expirada. Recarregue a página.'], 403);
        }

        $page = self::request_page();
        if (!$page) {
            wp_send_json_error(['message' => 'Página inválida.'], 400);
        }

        if (!self::check_caps($page)) {
            wp_send_json_error(['message' => 'Sem permissão.'], 403);
        }

        wp_send_json_success([
            'patches' => array_map([__CLASS__, 'patch_for_editor'], self::page_patches($page['path'], (int) $page['post_id'])),
        ]);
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
