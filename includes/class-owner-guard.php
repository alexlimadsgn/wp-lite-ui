<?php
/**
 * Soul UI — Proteção da conta do dono do site.
 *
 * Para todos os outros usuários (inclusive administradores):
 * - a conta do dono não aparece na lista de Utilizadores, nas contagens, na busca
 *   de usuários da API REST nem no seletor do Gerir Acessos;
 * - não podem editar, apagar, remover, rebaixar, trocar a senha nem gerir senhas
 *   de aplicação dessa conta, nem pelo endereço direto, ações em massa ou API;
 * - não podem desativar o Soul UI (o que removeria esta proteção).
 *
 * A conta continua aparecendo como autora dos posts e nas listas de autor do editor:
 * escondê-la ali faria o WordPress trocar o autor dos posts do dono ao salvar.
 *
 * O dono é o usuário com ID 1 (filtro "soul_ui_owner_user_id").
 */

defined('ABSPATH') || exit;

class WP_Admin_UI_Owner_Guard {

    /** Capacidades que agem sobre um usuário específico (args[0] = ID do usuário). */
    private const USER_CAPS = [
        'edit_user',
        'delete_user',
        'remove_user',
        'promote_user',
        'edit_user_meta',
        'delete_user_meta',
        'add_user_meta',
        'create_app_password',
        'list_app_passwords',
        'read_app_password',
        'edit_app_password',
        'delete_app_passwords',
        'delete_app_password',
    ];

    public static function init(): void {
        add_filter('map_meta_cap', [__CLASS__, 'protect_caps'], 10, 4);
        add_action('pre_get_users', [__CLASS__, 'hide_from_user_queries']);
        add_filter('rest_user_query', [__CLASS__, 'hide_from_rest'], 10, 2);
        add_filter('views_users', [__CLASS__, 'fix_user_counts']);
    }

    public static function owner_id(): int {
        return (int) apply_filters('soul_ui_owner_user_id', 1);
    }

    private static function is_owner_viewing(): bool {
        return get_current_user_id() === self::owner_id();
    }

    /**
     * Bloqueia ações sobre a conta do dono e a desativação do Soul UI para os demais.
     */
    public static function protect_caps(array $caps, string $cap, int $user_id, array $args): array {
        $owner = self::owner_id();
        if ($user_id === $owner) {
            return $caps;
        }

        if (in_array($cap, self::USER_CAPS, true) && isset($args[0]) && (int) $args[0] === $owner) {
            return ['do_not_allow'];
        }

        if ('deactivate_plugin' === $cap && isset($args[0]) && defined('WP_ADMIN_UI_BASENAME') && WP_ADMIN_UI_BASENAME === $args[0]) {
            return ['do_not_allow'];
        }

        return $caps;
    }

    /**
     * Esconde o dono da lista de Utilizadores e do seletor do Gerir Acessos.
     * As listas de autor (editor, filtros) não são afetadas.
     */
    public static function hide_from_user_queries(WP_User_Query $query): void {
        if (self::is_owner_viewing() || !is_admin() || wp_doing_ajax()) {
            return;
        }

        global $pagenow;
        // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- só leitura
        $page = isset($_GET['page']) ? sanitize_key(wp_unslash($_GET['page'])) : '';
        if ('users.php' !== $pagenow && 'gerir-acessos' !== $page) {
            return;
        }

        self::exclude_owner($query);
    }

    /**
     * API REST: esconde o dono da listagem de usuários (/wp/v2/users), exceto
     * na lista de autores usada pelo editor de blocos (who=authors).
     */
    public static function hide_from_rest(array $prepared_args, WP_REST_Request $request): array {
        if (self::is_owner_viewing() || $request->get_param('who')) {
            return $prepared_args;
        }
        $exclude = isset($prepared_args['exclude']) ? (array) $prepared_args['exclude'] : [];
        $exclude[] = self::owner_id();
        $prepared_args['exclude'] = array_values(array_unique(array_map('intval', $exclude)));
        return $prepared_args;
    }

    private static function exclude_owner(WP_User_Query $query): void {
        $owner   = self::owner_id();
        $include = (array) $query->get('include');
        if ($include) {
            $query->set('include', array_values(array_diff(array_map('intval', $include), [$owner])));
            if (!$query->get('include')) {
                $query->set('include', [0]); // nada a listar
            }
            return;
        }
        $exclude   = (array) $query->get('exclude');
        $exclude[] = $owner;
        $query->set('exclude', array_values(array_unique(array_map('intval', $exclude))));
    }

    /**
     * Corrige as contagens das abas de Utilizadores (Todos / Administrador …),
     * que o WordPress calcula sem passar pela consulta acima.
     */
    public static function fix_user_counts(array $views): array {
        if (self::is_owner_viewing()) {
            return $views;
        }
        $owner = get_userdata(self::owner_id());
        if (!$owner) {
            return $views;
        }
        $keys = array_merge(['all'], (array) $owner->roles);
        foreach ($keys as $key) {
            if (!isset($views[$key])) {
                continue;
            }
            $views[$key] = preg_replace_callback(
                '/(<span class="count">\(?)([\d.,\s]+)(\)?<\/span>)/',
                static function ($m) {
                    $n = (int) preg_replace('/\D/', '', $m[2]);
                    return $m[1] . number_format_i18n(max(0, $n - 1)) . $m[3];
                },
                $views[$key],
                1
            );
        }
        return $views;
    }
}
