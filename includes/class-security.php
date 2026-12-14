<?php
/**
 * WP Notion UI — Security & Metadata Handling
 * Handles restrictions like disabling file editing and intercepting plugin details/updates.
 */

defined('ABSPATH') || exit;

class WP_Admin_UI_Security {

    public static function init(): void {
        // Desativar Gutenberg (Block Editor) por padrão
        add_filter('use_block_editor_for_post', '__return_false', 100);
        add_filter('use_block_editor_for_post_type', '__return_false', 100);
        add_filter('use_widgets_block_editor', '__return_false', 100);

        // Remove "Edit" link from the plugins list for this plugin
        add_filter('plugin_action_links', [__CLASS__, 'remove_edit_link'], 10, 2);

        // Hide this plugin from the Plugin File Editor dropdown
        add_filter('all_plugins', [__CLASS__, 'hide_from_editor']);

        // Override Plugin Information modal (Ver detalhes)
        add_filter('plugins_api', [__CLASS__, 'override_plugins_api'], 10, 3);

        // Ocultar texto do rodapé do WordPress ("Obrigado por criar com o WordPress" e versão)
        add_filter('admin_footer_text', '__return_empty_string', 100);
        add_filter('update_footer', '__return_empty_string', 100);

        // Desativar submenus indesejados de Aparência (Tipos de Letra e Padrões)
        add_action('admin_menu', [__CLASS__, 'clean_appearance_submenus'], 999);

        // Prevent update checks against WordPress.org for this custom plugin
        add_filter('site_transient_update_plugins', [__CLASS__, 'disable_external_update_checks']);

        // Sanitiza o retorno do Personalizador para evitar redirecionamentos a update.php
        add_filter('wp_redirect', [__CLASS__, 'sanitize_customizer_return_redirect'], 10, 2);
        add_action('admin_init', [__CLASS__, 'intercept_invalid_theme_update_request']);

        // Botão fechar (X) do Personalizar: sem acesso a Temas, volta ao Painel
        add_action('customize_controls_init', [__CLASS__, 'customizer_return_fallback']);
    }

    /**
     * O X do Personalizar volta para Aparência → Temas. Se o usuário não pode abrir
     * essa tela (sem permissão do WordPress ou restrito no Gerir Acessos), volta ao Painel.
     */
    public static function customizer_return_fallback(): void {
        global $wp_customize;
        if (!$wp_customize instanceof WP_Customize_Manager) {
            return;
        }

        $return = $wp_customize->get_return_url();
        $path   = (string) wp_parse_url($return, PHP_URL_PATH);
        if ('themes.php' !== wp_basename($path)) {
            return;
        }

        // Páginas de tema em Aparência (themes.php?page=...) seguem as regras do próprio menu
        parse_str((string) wp_parse_url($return, PHP_URL_QUERY), $query);
        $key = isset($query['page']) ? sanitize_key($query['page']) : 'themes.php';

        $can = isset($query['page']) ? true : current_user_can('switch_themes');
        if ($can && class_exists('WP_Admin_UI_Access')) {
            $user_id = get_current_user_id();
            if (WP_Admin_UI_Access::is_restricted($user_id) && !WP_Admin_UI_Access::is_menu_allowed($key, $user_id)) {
                $can = false;
            }
        }

        if (!$can) {
            $wp_customize->set_return_url(admin_url('index.php'));
        }
    }

    /**
     * Remove submenus indesejados de Aparência (themes.php).
     */
    public static function clean_appearance_submenus(): void {
        // Remove 'Tipos de letra' / Font Library
        remove_submenu_page('themes.php', 'font-library.php');
        remove_submenu_page('themes.php', 'site-editor.php?path=%2Ffont-library');
        remove_submenu_page('themes.php', 'admin.php?page=font-library');

        // Remove 'Padrões' / Patterns (wp_block / site-editor)
        remove_submenu_page('themes.php', 'edit.php?post_type=wp_block');
        remove_submenu_page('themes.php', 'site-editor.php?path=%2Fpatterns');
    }




    /**
     * Remove the "Edit" link in the plugins list.
     */
    public static function remove_edit_link(array $actions, string $plugin_file): array {
        if (strpos($plugin_file, 'admin-ui.php') !== false || strpos($plugin_file, 'soul-ui.php') !== false) {
            unset($actions['edit']);
        }
        return $actions;
    }

    /**
     * Hide the plugin from the File Editor selection dropdown.
     */
    public static function hide_from_editor(array $plugins): array {
        $screen = function_exists('get_current_screen') ? get_current_screen() : null;
        
        if ($screen && 'plugin-editor' === $screen->base) {
            // Find our plugin in the list and remove it
            foreach ($plugins as $file => $data) {
                if (strpos($file, 'admin-ui.php') !== false || strpos($file, 'soul-ui.php') !== false) {
                    unset($plugins[$file]);
                    break;
                }
            }
        }
        
        return $plugins;
    }

    /**
     * Override plugin details modal (Ver detalhes) to prevent loading another plugin from WordPress.org.
     */
    public static function override_plugins_api($res, string $action, object $args) {
        if ('plugin_information' === $action && isset($args->slug)) {
            $slugs = ['admin-ui', 'soul-ui', 'admin-ui/admin-ui.php', 'soul-ui/soul-ui.php'];
            if (in_array($args->slug, $slugs, true)) {
                $res = new stdClass();
                $res->name          = 'Soul UI';
                $res->slug          = 'soul-ui';
                $res->version       = WP_ADMIN_UI_VERSION;
                $res->author        = '<a href="https://alexlimadsgn.framer.ai/" target="_blank" rel="noopener noreferrer">Alex Lima</a>';
                $res->homepage      = 'https://alexlimadsgn.framer.ai/';
                $res->requires      = '6.0';
                $res->tested        = '6.6';
                $res->requires_php  = '7.4';
                $res->downloaded    = 0;
                $res->last_updated  = '2026-08-10';
                $res->sections      = [
                    'description' => 'Transforma o painel do WordPress em uma interface moderna e minimalista com controle de acessos integrado, editor Monaco e analytics.',
                    'changelog'   => '<h4>2.9.0</h4><ul><li>Live Editor: pegas de tamanho no elemento selecionado — arraste a direita, o fundo ou o canto para mudar largura e altura (passos de 4 px, medidas à vista), gravadas pelo separador Style.</li></ul><h4>2.8.0</h4><ul><li>Live Editor: editor de texto rico para conteúdos longos (formatos, negrito/itálico, links, listas, citações, colar limpo, modo expandido).</li><li>Separador Style com rolagem própria.</li></ul><h4>2.7.0</h4><ul><li>Live Editor: novo separador Style — propriedades CSS como num editor de design (layout, flex, espaçamento, radius, blending, tipografia, fill, borda, sombras, filtros).</li><li>Estilos por classe gravados no CSS adicional do tema (bloco gerido, preserva o CSS manual) ou só no elemento.</li></ul><h4>2.6.0</h4><ul><li>Live Editor: dropzone de imagens — arraste ficheiros para enviar diretamente para a Biblioteca de Média, com progresso; clique para abrir a biblioteca.</li><li>Imagem destacada, imagens e galerias com pré-visualização, Trocar/Remover e substituição por arrastar.</li><li>Grids de CPT sem post_class() reconhecidos pelos links dos cartões, e opção manual de lista.</li></ul><h4>2.5.0</h4><ul><li>Live Editor: separador HTML com o editor Monaco (realce de sintaxe, formatar HTML, Ctrl+S).</li><li>Painel lateral redimensionável (largura guardada) e caminho do elemento numa só linha.</li><li>Cursores corretos no painel durante o modo de edição.</li></ul><h4>2.4.0</h4><ul><li>Live Editor: painel contextual (texto, links, botões, imagens com a Biblioteca de Média), edição dos dados reais do post e campos Meta Box, listas de CPT (adicionar, reordenar, enviar para a lixeira) e galerias.</li><li>Botão de lápis visível em fundos claros e escuros.</li></ul><h4>2.3.0</h4><ul><li>Live Editor: botão de lápis flutuante para editar o HTML de qualquer página diretamente no site, com destaque azul dos elementos e edições guardadas para todos os visitantes.</li></ul><h4>2.2.0</h4><ul><li>Interface moderna com controle de acessos integrado, Editor Monaco e WP Analytics.</li></ul>',
                ];
                return $res;
            }
        }
        return $res;
    }

    /**
     * Prevent WordPress.org repository from offering update package for this private plugin.
     */
    public static function disable_external_update_checks($transient) {
        if (is_object($transient)) {
            $plugin_files = ['admin-ui/admin-ui.php', 'soul-ui/soul-ui.php', 'soul-ui/admin-ui.php'];
            foreach ($plugin_files as $plugin_file) {
                if (isset($transient->response[$plugin_file])) {
                    unset($transient->response[$plugin_file]);
                }
                if (isset($transient->no_update[$plugin_file])) {
                    unset($transient->no_update[$plugin_file]);
                }
            }
        }
        return $transient;
    }

    /**
     * Sanitiza qualquer redirecionamento originado pelo Personalizador ou que aponte para update.php
     */
    public static function sanitize_customizer_return_redirect(string $location, int $status): string {
        // Só redireciona upload-theme sem pacote; o fluxo de substituição
        // (update.php?action=upload-theme&package=…&overwrite=…) precisa seguir.
        if (strpos($location, 'action=upload-theme') !== false && strpos($location, 'package=') === false) {
            return admin_url('themes.php');
        }
        return $location;
    }

    /**
     * Intercepta acessos GET inválidos em update.php para upload de tema sem pacote anexado
     * e redireciona o usuário em segurança de volta para a tela de Temas.
     */
    public static function intercept_invalid_theme_update_request(): void {
        global $pagenow;
        if ('update.php' === $pagenow) {
            $action = isset($_GET['action']) ? sanitize_key($_GET['action']) : '';
            // Se for tentativa de upload sem envio via POST multipart
            // O botão "Substituir pelo carregado" usa GET com package + overwrite: não interceptar.
            if ('upload-theme' === $action && empty($_FILES) && empty($_POST) && empty($_GET['package'])) {
                wp_safe_redirect(admin_url('themes.php'));
                exit;
            }
        }
    }
}


