<?php
/**
 * Plugin Name:       WP Lite UI — Live Editor
 * Plugin URI:        https://alexlimadsgn.framer.ai/
 * Description:       Editor ao vivo de páginas no front-end: edite textos, imagens, links, dados dos posts e estilos diretamente no site. Não altera a interface do painel do WordPress.
 * Version:           3.0.0
 * Requires at least: 6.0
 * Requires PHP:      7.4
 * Author:            Alex Lima
 * Author URI:        https://alexlimadsgn.framer.ai/
 * License:           MIT
 * License URI:       https://opensource.org/licenses/MIT
 * Text Domain:       wp-lite-ui
 */

defined('ABSPATH') || exit;

if (!defined('WP_ADMIN_UI_DIR')) {
    define('WP_ADMIN_UI_DIR', plugin_dir_path(__FILE__));
    define('WP_ADMIN_UI_URL', plugin_dir_url(__FILE__));
    define('WP_ADMIN_UI_VERSION', '3.0.0');
    define('WP_ADMIN_UI_BASENAME', plugin_basename(__FILE__));

    // Versão dos CSS/JS nas URLs (?ver=): muda sempre que um ficheiro do editor muda,
    // para o navegador, a CDN e a cache do alojamento nunca servirem ficheiros antigos.
    define('WP_ADMIN_UI_ASSET_VER', (static function () {
        $latest = 0;
        foreach (['assets/*.css', 'assets/*.js'] as $pattern) {
            foreach ((array) glob(plugin_dir_path(__FILE__) . $pattern) as $file) {
                $latest = max($latest, (int) @filemtime($file));
            }
        }
        return WP_ADMIN_UI_VERSION . '.' . $latest;
    })());

    require_once WP_ADMIN_UI_DIR . 'includes/class-live-editor.php';

    register_activation_hook(__FILE__, [WP_Admin_UI_Live_Editor::class, 'activate']);

    add_action('plugins_loaded', [WP_Admin_UI_Live_Editor::class, 'init']);
}
