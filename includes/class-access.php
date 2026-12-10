<?php
defined('ABSPATH') || exit;

class WP_Admin_UI_Access
{
    private static $instance = null;
    private $table_name;
    private $original_menu = array();
    private $original_submenu = array();
    private static $allowed_cache = array();

    /**
     * Capacidades sensíveis e as telas que as justificam. Um usuário restrito sem acesso
     * a nenhuma delas perde a capacidade (vale também para AJAX e REST).
     */
    private static $guarded_caps = array(
        'activate_plugins' => array('plugins.php'),
        'delete_plugins'   => array('plugins.php'),
        'update_plugins'   => array('plugins.php', 'update-core.php'),
        'install_plugins'  => array('plugin-install.php'),
        'edit_plugins'     => array('plugin-editor.php', 'code-editor-ide', 'code-editor-plugins'),
        'switch_themes'    => array('themes.php'),
        'delete_themes'    => array('themes.php'),
        'update_themes'    => array('themes.php', 'update-core.php'),
        'install_themes'   => array('theme-install.php', 'themes.php'),
        'edit_themes'      => array('theme-editor.php', 'code-editor-ide', 'code-editor-themes'),
        'update_core'      => array('update-core.php'),
        'create_users'     => array('user-new.php'),
        'edit_users'       => array('users.php'),
        'delete_users'     => array('users.php'),
        'promote_users'    => array('users.php'),
        'remove_users'     => array('users.php'),
    );

    public static function init()
    {
        self::get_instance();
    }

    public static function get_instance()
    {
        if (null === self::$instance) {
            self::$instance = new self();
        }
        return self::$instance;
    }

    private function __construct()
    {
        global $wpdb;
        $this->table_name = $wpdb->prefix . 'user_menu_access';

        add_action('admin_menu', array($this, 'add_admin_menu'));
        add_action('admin_enqueue_scripts', array($this, 'enqueue_admin_scripts'));
        add_action('wp_ajax_save_user_menu_access', array($this, 'ajax_save_user_menu_access'));
        
        // Filtro para modificar menus no admin
        add_action('admin_menu', array($this, 'filter_admin_menus'), 999);

        // Validação de acesso direto via URL no admin_init
        add_action('admin_init', array($this, 'check_admin_page_access'));

        // Bloqueio real: retira capacidades das áreas não liberadas
        add_filter('user_has_cap', array($this, 'filter_user_capabilities'), 100, 4);
    }

    /**
     * Normaliza slugs para evitar inconsistências (ex: customize.php com query args,
     * ou "&amp;" que o WordPress grava nos slugs de taxonomias)
     */
    public static function normalize_slug($slug)
    {
        $slug = str_replace('&amp;', '&', (string) $slug);
        if (strpos($slug, 'customize.php') === 0) {
            return 'customize.php';
        }
        return $slug;
    }

    /**
     * Dono do site: nunca é restringido. Padrão: usuário de ID 1.
     */
    public static function is_owner($user_id)
    {
        return (int) $user_id === (int) apply_filters('soul_ui_owner_user_id', 1);
    }

    /**
     * Obtém os menus permitidos para um determinado usuário
     */
    public static function get_user_allowed_menus($user_id)
    {
        global $wpdb;
        $table_name = $wpdb->prefix . 'user_menu_access';
        $user_id = (int) $user_id;
        $cache_key = $table_name . ':' . $user_id;

        if (!isset(self::$allowed_cache[$cache_key])) {
            $allowed = $wpdb->get_col($wpdb->prepare(
                "SELECT menu_slug FROM {$table_name} WHERE user_id = %d",
                $user_id
            ));

            self::$allowed_cache[$cache_key] = is_array($allowed)
                ? array_map(array(__CLASS__, 'normalize_slug'), $allowed)
                : array();
        }

        return self::$allowed_cache[$cache_key];
    }

    /**
     * Indica se o usuário tem alguma restrição de acesso configurada
     */
    public static function is_restricted($user_id)
    {
        return $user_id > 0 && !self::is_owner($user_id) && !empty(self::get_user_allowed_menus($user_id));
    }

    /**
     * Retira capacidades sensíveis de usuários restritos
     */
    public function filter_user_capabilities($allcaps, $caps, $args, $user)
    {
        $guarded = array_intersect((array) $caps, array_keys(self::$guarded_caps));
        if (empty($guarded) || empty($user->ID) || !self::is_restricted((int) $user->ID)) {
            return $allcaps;
        }

        $allowed_menus = self::get_user_allowed_menus($user->ID);

        foreach ($guarded as $cap) {
            $granted = false;
            foreach (self::$guarded_caps[$cap] as $slug) {
                if (self::is_menu_allowed_for_request($slug, $allowed_menus)) {
                    $granted = true;
                    break;
                }
            }
            if (!$granted) {
                $allcaps[$cap] = false;
            }
        }

        return $allcaps;
    }

    /**
     * Verifica se um menu pai (grupo) é permitido
     */
    public static function is_parent_allowed($parent_slug, $allowed_menus)
    {
        $norm_parent = self::normalize_slug($parent_slug);

        if (in_array('parent:' . $norm_parent, $allowed_menus, true)) {
            return true;
        }

        // Compatibilidade com formato antigo sem prefixo
        if (in_array($norm_parent, $allowed_menus, true)) {
            return true;
        }

        // Se houver qualquer submenu do formato parent_slug::child_slug permitido
        foreach ($allowed_menus as $m) {
            if (strpos($m, $norm_parent . '::') === 0) {
                return true;
            }
        }

        return false;
    }

    /**
     * Verifica se um item/submenu específico é permitido para o usuário
     */
    public static function is_menu_allowed($item_key, $user_id = 0)
    {
        if (!$user_id) {
            $user_id = get_current_user_id();
        }

        // O dono do site sempre tem acesso total
        if (self::is_owner($user_id)) {
            return true;
        }

        $allowed_menus = self::get_user_allowed_menus($user_id);

        if (empty($allowed_menus)) {
            return true;
        }

        $normalized_key = self::normalize_slug($item_key);

        // 1. Verificação exata da chave salva
        if (in_array($normalized_key, $allowed_menus, true)) {
            return true;
        }

        // 2. Chave composta 'parent_slug::child_slug'
        if (strpos($normalized_key, '::') !== false) {
            list($parent_slug, $child_slug) = explode('::', $normalized_key, 2);
            $norm_child = self::normalize_slug($child_slug);
            $norm_parent = self::normalize_slug($parent_slug);

            // Se o filho isolado estiver em allowed_menus (formato antigo)
            if (in_array($norm_child, $allowed_menus, true)) {
                return true;
            }

            // Se parent e child tem o mesmo slug no formato antigo (ex: themes.php)
            if ($norm_child === $norm_parent && in_array($norm_parent, $allowed_menus, true)) {
                $has_new_format = false;
                foreach ($allowed_menus as $m) {
                    if (strpos($m, $norm_parent . '::') === 0 || strpos($m, 'parent:' . $norm_parent) === 0) {
                        $has_new_format = true;
                        break;
                    }
                }
                if (!$has_new_format) {
                    return true;
                }
            }
        } else {
            // Chave simples sem '::' (ex: 'parent:themes.php')
            if (strpos($normalized_key, 'parent:') === 0) {
                $raw_parent = substr($normalized_key, 7);
                if (in_array($raw_parent, $allowed_menus, true)) {
                    return true;
                }
            }
        }

        return false;
    }

    /**
     * Verifica se o acesso a um slug requisitado via URL é permitido
     */
    private static function is_menu_allowed_for_request($slug, $allowed_menus)
    {
        $norm_slug = self::normalize_slug($slug);

        if (in_array($norm_slug, $allowed_menus, true)) {
            return true;
        }

        foreach ($allowed_menus as $allowed) {
            if (strpos($allowed, '::') !== false) {
                list($p, $c) = explode('::', $allowed, 2);
                if (self::normalize_slug($c) === $norm_slug) {
                    return true;
                }
            }
        }

        if (!in_array('parent:' . $norm_slug, $allowed_menus, true)) {
            return false;
        }

        // Nos menus nativos, a tela do menu pai tem um item próprio na lista. Se há
        // submenus gravados e esse item ficou desmarcado, marcar o grupo não a libera.
        $has_own_child = preg_match(
            '/^(index|edit|upload|themes|plugins|users|tools|options-general|edit-comments)\.php(\?|$)/',
            $norm_slug
        );
        if ($has_own_child) {
            foreach ($allowed_menus as $allowed) {
                if (strpos($allowed, $norm_slug . '::') === 0) {
                    return false; // "slug::slug" já teria sido aceito acima
                }
            }
        }

        return true;
    }

    /**
     * Adiciona menu no admin
     */
    public function add_admin_menu()
    {
        add_menu_page(
            __('Gerir Acessos', 'admin-ui'),
            __('Gerir Acessos', 'admin-ui'),
            'manage_options',
            'gerir-acessos',
            array($this, 'render_admin_page'),
            'dashicons-groups',
            30
        );
    }

    /**
     * Carrega scripts e estilos
     */
    public function enqueue_admin_scripts($hook)
    {
        if ('toplevel_page_gerir-acessos' !== $hook && strpos($hook, 'gerir-acessos') === false) {
            return;
        }

        wp_enqueue_style('ga-admin-style', WP_ADMIN_UI_URL . 'assets/admin-style.css', array(), WP_ADMIN_UI_ASSET_VER);
        wp_enqueue_script('ga-admin-script', WP_ADMIN_UI_URL . 'assets/admin-script.js', array('jquery'), WP_ADMIN_UI_ASSET_VER, true);

        wp_localize_script('ga-admin-script', 'ga_ajax', array(
            'ajax_url' => admin_url('admin-ajax.php'),
            'nonce' => wp_create_nonce('ga_ajax_nonce')
        ));
    }

    /**
     * Obtém todos os menus do admin em estrutura hierárquica
     * Retorna array de grupos: cada grupo tem 'parent' e 'children'
     */
    private function get_all_admin_menus()
    {
        global $menu, $submenu;

        $groups = array();

        if (empty($menu)) {
            return $groups;
        }

        foreach ($menu as $item) {
            if (empty($item[0]) || empty($item[2])) {
                continue;
            }

            if (!current_user_can($item[1])) {
                continue;
            }

            $parent_slug = self::normalize_slug($item[2]);

            $parent = array(
                'slug'  => $parent_slug,
                'key'   => 'parent:' . $parent_slug,
                'title' => wp_strip_all_tags($item[0]),
                'icon'  => isset($item[6]) ? $item[6] : 'dashicons-admin-generic',
            );

            $children = array();

            if (isset($submenu[$item[2]]) && is_array($submenu[$item[2]])) {
                foreach ($submenu[$item[2]] as $subitem) {
                    if (empty($subitem[0]) || empty($subitem[2])) {
                        continue;
                    }
                    $child_slug = self::normalize_slug($subitem[2]);
                    $children[] = array(
                        'slug'  => $child_slug,
                        'key'   => $parent_slug . '::' . $child_slug,
                        'title' => wp_strip_all_tags($subitem[0]),
                    );
                }
            }

            // Submenus de "Adicionar" para Temas e Plugins
            if ($parent_slug === 'themes.php' && current_user_can('install_themes')) {
                $add_key = 'themes.php::theme-install.php';
                $exists = array_filter($children, fn($c) => $c['key'] === $add_key);
                if (empty($exists)) {
                    array_unshift($children, array(
                        'slug'  => 'theme-install.php',
                        'key'   => $add_key,
                        'title' => __('Adicionar Tema', 'admin-ui'),
                    ));
                }
            }

            if ($parent_slug === 'plugins.php' && current_user_can('install_plugins')) {
                $add_key = 'plugins.php::plugin-install.php';
                $exists = array_filter($children, fn($c) => $c['key'] === $add_key);
                if (empty($exists)) {
                    array_unshift($children, array(
                        'slug'  => 'plugin-install.php',
                        'key'   => $add_key,
                        'title' => __('Adicionar Plugin', 'admin-ui'),
                    ));
                }
            }

            $groups[] = array(
                'parent'   => $parent,
                'children' => $children,
            );
        }

        return $groups;
    }

    /**
     * Renderiza página de administração
     */
    public function render_admin_page()
    {
        global $wpdb;

        $users        = get_users(array('orderby' => 'display_name'));
        $menu_groups  = $this->get_all_admin_menus();
        $selected_user = isset($_GET['user_id']) ? intval($_GET['user_id']) : 0;

        $user_menus_array = array();
        if ($selected_user > 0) {
            $user_menus = $wpdb->get_results($wpdb->prepare(
                "SELECT menu_slug FROM {$this->table_name} WHERE user_id = %d",
                $selected_user
            ), ARRAY_A);
            foreach ($user_menus as $row) {
                $user_menus_array[] = $row['menu_slug'];
            }
        }

?>
        <div class="wrap ga-wrap">
            <div class="ga-head">
                <div class="ga-head-text">
                    <h1><?php _e('Gerir Acessos', 'admin-ui'); ?></h1>
                    <p class="ga-head-sub"><?php _e('Escolha um usuário e defina quais menus ele pode ver no painel.', 'admin-ui'); ?></p>
                </div>
                <?php if ($selected_user > 0 && $selected_user !== get_current_user_id()) : ?>
                <button type="submit" form="ga-menu-access-form" class="button button-primary ga-save-btn" id="ga-save-access">
                    <?php _e('Salvar alterações', 'admin-ui'); ?>
                </button>
                <?php endif; ?>
            </div>

            <div class="ga-container">

                <div class="ga-card ga-user-selector">
                    <label for="ga-user-select" class="ga-label"><?php _e('Usuário', 'admin-ui'); ?></label>
                    <div class="ga-user-field">
                        <select id="ga-user-select" name="user_id">
                            <option value=""><?php _e('— Selecione um usuário —', 'admin-ui'); ?></option>
                            <?php foreach ($users as $user) : ?>
                                <option value="<?php echo esc_attr($user->ID); ?>" <?php selected($selected_user, $user->ID); ?>>
                                    <?php echo esc_html($user->display_name) . ' (' . esc_html($user->user_email) . ')'; ?>
                                </option>
                            <?php endforeach; ?>
                        </select>
                        <button type="button" id="ga-load-menu-access" class="button">
                            <?php _e('Carregar', 'admin-ui'); ?>
                        </button>
                    </div>
                </div>

                <?php if ($selected_user > 0 && $selected_user === get_current_user_id()) : ?>
                <div class="ga-card ga-empty-state">
                    <span class="dashicons dashicons-lock"></span>
                    <p><?php _e('Você não pode alterar o seu próprio acesso.', 'admin-ui'); ?></p>
                </div>

                <?php elseif ($selected_user > 0) : ?>

                <form id="ga-menu-access-form">
                    <input type="hidden" name="user_id" value="<?php echo esc_attr($selected_user); ?>">
                    <?php wp_nonce_field('save_menu_access', 'ga_nonce'); ?>

                    <div class="ga-toolbar">
                        <div class="ga-toolbar-left">
                            <span class="ga-section-title"><?php _e('Menus', 'admin-ui'); ?></span>
                            <span class="ga-badge" id="ga-count-badge">0 selecionados</span>
                        </div>
                        <div class="ga-toolbar-right">
                            <button type="button" class="button ga-btn-ghost" id="ga-select-all"><?php _e('Selecionar tudo', 'admin-ui'); ?></button>
                            <button type="button" class="button ga-btn-ghost" id="ga-deselect-all"><?php _e('Limpar', 'admin-ui'); ?></button>
                            <button type="button" class="button ga-btn-ghost" id="ga-expand-all"><?php _e('Expandir', 'admin-ui'); ?></button>
                            <button type="button" class="button ga-btn-ghost" id="ga-collapse-all"><?php _e('Recolher', 'admin-ui'); ?></button>
                        </div>
                    </div>

                    <div class="ga-groups">
                    <?php foreach ($menu_groups as $group) :
                        $parent   = $group['parent'];
                        $children = $group['children'];

                        $parent_checked   = self::is_menu_allowed($parent['key'], $selected_user);
                        $children_checked = array();
                        foreach ($children as $child) {
                            $children_checked[$child['key']] = self::is_menu_allowed($child['key'], $selected_user);
                        }
                        $group_open = $parent_checked ? ' ga-group--open' : '';
                    ?>
                        <div class="ga-group<?php echo $group_open; ?>">
                            <div class="ga-group-header">
                                <?php if (!empty($children)) : ?>
                                <button type="button" class="ga-toggle-btn" aria-label="<?php esc_attr_e('Expandir/Recolher', 'admin-ui'); ?>">
                                    <svg class="ga-toggle-icon" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
                                </button>
                                <?php else : ?>
                                <span class="ga-toggle-spacer"></span>
                                <?php endif; ?>

                                <span class="ga-parent-icon">
                                    <?php
                                    $icon = $parent['icon'];
                                    if (strpos($icon, 'dashicons-') === 0) {
                                        echo '<span class="dashicons ' . esc_attr($icon) . '"></span>';
                                    } elseif (strpos($icon, 'data:image') === 0) {
                                        echo '<img src="' . esc_attr($icon) . '" width="16" height="16" alt="" />';
                                    } else {
                                        echo '<span class="dashicons dashicons-admin-generic"></span>';
                                    }
                                    ?>
                                </span>
                                <span class="ga-parent-text">
                                    <span class="ga-parent-title"><?php echo esc_html($parent['title']); ?></span>
                                    <?php if (!empty($children)) : ?>
                                    <span class="ga-submenu-count"><?php echo count($children); ?> submenu<?php echo count($children) !== 1 ? 's' : ''; ?></span>
                                    <?php endif; ?>
                                </span>

                                <label class="ga-switch ga-parent-label" title="<?php esc_attr_e('Ativar menu', 'admin-ui'); ?>">
                                    <input type="checkbox"
                                           class="ga-parent-check"
                                           role="switch"
                                           name="menus[]"
                                           value="<?php echo esc_attr($parent['key']); ?>"
                                           <?php checked($parent_checked); ?>
                                           data-group="<?php echo esc_attr($parent['slug']); ?>">
                                    <span class="ga-switch-track"><span class="ga-switch-thumb"></span></span>
                                    <span class="screen-reader-text"><?php echo esc_html($parent['title']); ?></span>
                                </label>
                            </div>

                            <?php if (!empty($children)) : ?>
                            <div class="ga-group-children">
                                <?php foreach ($children as $child) : ?>
                                <label class="ga-child-label">
                                    <input type="checkbox"
                                           class="ga-child-check"
                                           name="menus[]"
                                           value="<?php echo esc_attr($child['key']); ?>"
                                           <?php checked($children_checked[$child['key']]); ?>
                                           data-parent="<?php echo esc_attr($parent['slug']); ?>">
                                    <span class="ga-child-title"><?php echo esc_html($child['title']); ?></span>
                                </label>
                                <?php endforeach; ?>
                            </div>
                            <?php endif; ?>
                        </div>
                    <?php endforeach; ?>
                    </div>

                    <div id="ga-message" class="ga-message" hidden></div>
                </form>

                <?php else : ?>
                <div class="ga-card ga-empty-state">
                    <span class="dashicons dashicons-groups"></span>
                    <p><?php _e('Selecione um usuário acima para gerir os seus acessos.', 'admin-ui'); ?></p>
                </div>
                <?php endif; ?>

            </div>
        </div>
        <?php
    }

    /**
     * Salva acessos via AJAX
     */
    public function ajax_save_user_menu_access()
    {
        // Nonce próprio, impresso apenas na tela "Gerir Acessos"
        check_ajax_referer('ga_ajax_nonce', 'nonce');

        $current_id = get_current_user_id();

        // admin-ajax.php não passa pela checagem de menus: conferir aqui
        if (
            !current_user_can('manage_options')
            || (self::is_restricted($current_id)
                && !self::is_menu_allowed_for_request('gerir-acessos', self::get_user_allowed_menus($current_id)))
        ) {
            wp_send_json_error(array('message' => __('Permissão negada.', 'admin-ui')), 403);
        }

        global $wpdb;

        $user_id = isset($_POST['user_id']) ? absint($_POST['user_id']) : 0;

        if (!$user_id || !get_userdata($user_id)) {
            wp_send_json_error(array('message' => __('Usuário inválido.', 'admin-ui')), 400);
        }

        if (self::is_owner($user_id) && !self::is_owner($current_id)) {
            wp_send_json_error(array('message' => __('Usuário inválido.', 'admin-ui')), 400);
        }

        if ($user_id === $current_id) {
            wp_send_json_error(array('message' => __('Você não pode alterar o seu próprio acesso.', 'admin-ui')), 403);
        }

        $menus = isset($_POST['menus']) ? wp_unslash($_POST['menus']) : array();

        if (!is_array($menus)) {
            wp_send_json_error(array('message' => __('Dados inválidos.', 'admin-ui')), 400);
        }

        $menus = array_unique(array_filter(array_map('sanitize_text_field', array_filter($menus, 'is_string'))));

        // Remover acessos antigos
        $wpdb->delete($this->table_name, array('user_id' => $user_id), array('%d'));

        // Inserir novos acessos
        foreach ($menus as $menu_slug) {
            $menu_title = $this->get_menu_title_by_slug($menu_slug);

            $wpdb->insert(
                $this->table_name,
                array(
                    'user_id' => $user_id,
                    'menu_slug' => $menu_slug,
                    'menu_title' => $menu_title
                ),
                array('%d', '%s', '%s')
            );
        }

        self::$allowed_cache = array();

        wp_send_json_success(array(
            'message' => __('Acessos salvos com sucesso!', 'admin-ui')
        ));
    }

    /**
     * Busca título do menu pelo slug ou chave composta
     */
    private function get_menu_title_by_slug($slug)
    {
        global $menu, $submenu;

        if ($slug === 'themes.php::theme-install.php') {
            return __('Adicionar Tema', 'admin-ui');
        }
        if ($slug === 'plugins.php::plugin-install.php') {
            return __('Adicionar Plugin', 'admin-ui');
        }

        $raw_slug = $slug;
        if (strpos($slug, 'parent:') === 0) {
            $raw_slug = substr($slug, 7);
        } elseif (strpos($slug, '::') !== false) {
            list($p, $c) = explode('::', $slug, 2);
            $raw_slug = $c;
        }

        foreach ((array) $menu as $item) {
            if (self::normalize_slug($item[2]) === self::normalize_slug($raw_slug)) {
                return wp_strip_all_tags($item[0]);
            }
        }

        foreach ((array) $submenu as $parent => $items) {
            foreach ($items as $item) {
                if (self::normalize_slug($item[2]) === self::normalize_slug($raw_slug)) {
                    return wp_strip_all_tags($item[0]);
                }
            }
        }

        return $slug;
    }

    /**
     * Filtra menus no admin baseado nos acessos do usuário
     */
    public function filter_admin_menus()
    {
        global $menu, $submenu, $wpdb;

        $this->original_menu = $menu;
        $this->original_submenu = $submenu;

        $user_id = get_current_user_id();

        // NUNCA filtrar o dono do site
        if (self::is_owner($user_id)) {
            return;
        }

        $allowed_menus = self::get_user_allowed_menus($user_id);

        if (!empty($allowed_menus)) {
            // Filtrar menus principais (pais)
            foreach ($menu as $key => $item) {
                if (empty($item[2])) {
                    continue;
                }
                $parent_slug = self::normalize_slug($item[2]);

                if (!self::is_parent_allowed($parent_slug, $allowed_menus)) {
                    unset($menu[$key]);
                }
            }

            // Filtrar submenus (filhos)
            foreach ($submenu as $parent => $items) {
                $parent_slug = self::normalize_slug($parent);
                foreach ($items as $key => $item) {
                    if (empty($item[2])) {
                        continue;
                    }
                    $child_slug = self::normalize_slug($item[2]);
                    $child_key = $parent_slug . '::' . $child_slug;

                    if (!self::is_menu_allowed($child_key, $user_id)) {
                        unset($submenu[$parent][$key]);
                    }
                }

                if (empty($submenu[$parent])) {
                    unset($submenu[$parent]);
                }
            }
        }
    }

    /**
     * Obtém todos os slugs de menus e submenus originais mapeados
     */
    private function get_all_original_slugs()
    {
        $slugs = array();
        
        if (is_array($this->original_menu)) {
            foreach ($this->original_menu as $item) {
                if (!empty($item[2])) {
                    $slugs[] = self::normalize_slug($item[2]);
                }
            }
        }
        
        if (is_array($this->original_submenu)) {
            foreach ($this->original_submenu as $parent => $items) {
                if (is_array($items)) {
                    foreach ($items as $item) {
                        if (!empty($item[2])) {
                            $slugs[] = self::normalize_slug($item[2]);
                        }
                    }
                }
            }
        }

        $slugs[] = 'theme-install.php';
        $slugs[] = 'plugin-install.php';
        
        return array_unique($slugs);
    }

    /**
     * Lê um parâmetro textual da requisição (arrays são ignorados)
     */
    private static function request_value($source, $key)
    {
        return (isset($source[$key]) && is_string($source[$key])) ? wp_unslash($source[$key]) : '';
    }

    /**
     * Slugs da listagem e da tela "Adicionar" de um tipo de conteúdo
     */
    private static function post_type_slugs($post_type)
    {
        if ($post_type === 'attachment') {
            return array('upload.php');
        }
        if ($post_type === '' || $post_type === 'post') {
            return array('edit.php', 'post-new.php');
        }
        return array('edit.php?post_type=' . $post_type, 'post-new.php?post_type=' . $post_type);
    }

    /**
     * Slugs aceitos para uma página registrada por plugin (?page=)
     */
    private function plugin_page_slugs($page)
    {
        global $pagenow, $_parent_pages;

        $page = plugin_basename($page);
        $slugs = array($page, 'admin.php?page=' . $page, $pagenow . '?page=' . $page);

        $path = self::request_value($_GET, 'path');
        if ($path !== '') {
            $slugs[] = $page . '&path=' . $path;
        }

        // Tela filha sem item próprio no menu: vale o acesso ao menu pai
        if (!array_intersect($slugs, $this->get_all_original_slugs()) && !empty($_parent_pages[$page])) {
            $slugs[] = $_parent_pages[$page];
        }

        return $slugs;
    }

    /**
     * options.php: só aceita a gravação de um grupo de opções ligado a uma tela liberada.
     * O nonce de cada grupo é conferido em seguida pelo próprio WordPress.
     */
    private static function options_save_slugs()
    {
        $group = self::request_value($_REQUEST, 'option_page');

        if (self::request_value($_REQUEST, 'action') !== 'update' || $group === '' || $group === 'options') {
            return array();
        }

        if (in_array($group, array('general', 'writing', 'reading', 'discussion', 'media'), true)) {
            return array('options-' . $group . '.php');
        }

        // Grupo de plugin: a tela de origem precisa estar liberada
        $referer = self::request_value($_REQUEST, '_wp_http_referer');
        $query = array();
        parse_str((string) parse_url($referer, PHP_URL_QUERY), $query);

        if (!empty($query['page']) && is_string($query['page'])) {
            return array($query['page']);
        }

        $file = basename((string) parse_url($referer, PHP_URL_PATH));

        return ($file === '' || $file === 'options.php') ? array() : array($file);
    }

    /**
     * Identifica os slugs de menu que liberam a requisição atual do admin.
     * Cada tela considera apenas os parâmetros que o WordPress realmente usa nela.
     * Lista vazia = acesso negado.
     */
    private function get_current_request_slugs()
    {
        global $pagenow;

        if (isset($_GET['page'])) {
            $page = self::request_value($_GET, 'page');
            return $page === '' ? array() : $this->plugin_page_slugs($page);
        }

        $post_type = self::request_value($_REQUEST, 'post_type');

        switch ($pagenow) {
            case 'post.php':
            case 'revision.php':
                if ($pagenow === 'post.php') {
                    $post_id = intval(self::request_value($_GET, 'post'));
                    if (!$post_id) {
                        $post_id = intval(self::request_value($_POST, 'post_ID'));
                    }
                    if (!$post_id) {
                        if (self::request_value($_REQUEST, 'action') === 'post-quickdraft-save') {
                            return array('index.php');
                        }
                        return self::post_type_slugs($post_type);
                    }
                } else {
                    $post_id = 0;
                    foreach (array('revision', 'to', 'from') as $key) {
                        if (!$post_id) {
                            $post_id = intval(self::request_value($_REQUEST, $key));
                        }
                    }
                }

                $post = $post_id ? get_post($post_id) : null;
                if ($post && $post->post_type === 'revision') {
                    $post = get_post($post->post_parent);
                }
                return $post ? self::post_type_slugs($post->post_type) : array();

            case 'edit.php':
                return array(self::post_type_slugs($post_type)[0]);

            case 'post-new.php':
                $slugs = self::post_type_slugs($post_type);
                // Tipos sem item "Adicionar" no menu dependem do acesso à listagem
                return in_array($slugs[1], $this->get_all_original_slugs(), true) ? array($slugs[1]) : $slugs;

            case 'edit-tags.php':
            case 'term.php':
                $taxonomy = self::request_value($_REQUEST, 'taxonomy');
                if ($taxonomy === '') {
                    $taxonomy = 'post_tag';
                }
                $base = 'edit-tags.php?taxonomy=' . $taxonomy;
                if ($post_type !== '') {
                    return array($post_type === 'post' ? $base : $base . '&post_type=' . $post_type);
                }
                $slugs = array($base);
                $object = get_taxonomy($taxonomy);
                if ($object) {
                    foreach ((array) $object->object_type as $type) {
                        $slugs[] = $base . '&post_type=' . $type;
                    }
                }
                return $slugs;

            case 'user-edit.php':
                $edited = intval(self::request_value($_REQUEST, 'user_id'));
                return ($edited === get_current_user_id()) ? array('profile.php') : array('users.php');

            case 'authorize-application.php':
                return array('profile.php');

            case 'media.php':
                return array('upload.php');

            case 'media-upload.php':
                return array('upload.php', 'media-new.php');

            case 'comment.php':
                return array('edit-comments.php');

            case 'link.php':
                return array('link-manager.php');

            case 'link-add.php':
                return array('link-add.php', 'link-manager.php');

            case 'plugin-install.php':
                // O modal "Ver detalhes" também é aberto pela lista de plugins
                return self::request_value($_GET, 'tab') === 'plugin-information'
                    ? array('plugin-install.php', 'plugins.php', 'update-core.php')
                    : array('plugin-install.php');

            case 'update.php':
                $actions = array(
                    'install-plugin'                 => array('plugin-install.php'),
                    'upload-plugin'                  => array('plugin-install.php'),
                    'upload-plugin-cancel-overwrite' => array('plugin-install.php'),
                    'activate-plugin'                => array('plugins.php', 'plugin-install.php'),
                    'upgrade-plugin'                 => array('plugins.php', 'update-core.php'),
                    'update-selected'                => array('plugins.php', 'update-core.php'),
                    'install-theme'                  => array('theme-install.php'),
                    'upload-theme'                   => array('theme-install.php', 'themes.php'),
                    'upload-theme-cancel-overwrite'  => array('theme-install.php', 'themes.php'),
                    'upgrade-theme'                  => array('themes.php', 'update-core.php'),
                    'update-selected-themes'         => array('themes.php', 'update-core.php'),
                );
                $action = self::request_value($_GET, 'action');
                return isset($actions[$action]) ? $actions[$action] : array();

            case 'options.php':
                return self::options_save_slugs();

            case 'admin.php':
                if (isset($_GET['import'])) {
                    return array('import.php');
                }
                // Ações de plugins sobre um conteúdo (ex.: duplicar post)
                $post_id = intval(self::request_value($_REQUEST, 'post'));
                $type = $post_id ? get_post_type($post_id) : false;
                return $type ? self::post_type_slugs($type) : array();

            default:
                return array((string) $pagenow);
        }
    }

    /**
     * Valida o acesso direto via URL às telas do painel administrativo.
     * Usuários restritos têm o acesso negado por padrão.
     */
    public function check_admin_page_access()
    {
        if (defined('DOING_AJAX') && DOING_AJAX) {
            return;
        }

        global $pagenow;

        // Pontos de entrada sem tela: cada ação faz a própria verificação
        if (in_array($pagenow, array('admin-ajax.php', 'admin-post.php', 'async-upload.php'), true)) {
            return;
        }

        // Páginas informativas (com ?page= continuam sendo verificadas)
        $info_pages = array('about.php', 'credits.php', 'freedoms.php', 'privacy.php', 'contribute.php');
        if (in_array($pagenow, $info_pages, true) && !isset($_GET['page'])) {
            return;
        }

        $user_id = get_current_user_id();

        if (!self::is_restricted($user_id)) {
            return;
        }

        $allowed_menus = self::get_user_allowed_menus($user_id);
        $request_slugs = apply_filters('soul_ui_required_menu_slugs', $this->get_current_request_slugs(), $pagenow);

        foreach ((array) $request_slugs as $slug) {
            if (self::is_menu_allowed_for_request($slug, $allowed_menus)) {
                return;
            }
        }

        wp_die(
            __('Você não tem permissão para acessar esta página.', 'admin-ui'),
            __('Acesso Negado', 'admin-ui'),
            array('response' => 403)
        );
    }
}
