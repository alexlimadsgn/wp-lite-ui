<?php
/**
 * Plugin Name:       WP Lite UI — Live Editor
 * Plugin URI:        https://alexlimadsgn.framer.ai/
 * Description:       Editor ao vivo para o cliente: reescreve os textos no próprio site e cria ou edita itens de CPT numa janela simples. Não altera a interface do painel do WordPress.
 * Version:           4.0.1
 * Requires at least: 6.0
 * Requires PHP:      7.4
 * Author:            Alex Lima
 * Author URI:        https://alexlimadsgn.framer.ai/
 * License:           MIT
 * License URI:       https://opensource.org/licenses/MIT
 * Text Domain:       wp-lite-ui
 */

defined('ABSPATH') || exit;

if (!defined('WN_LIVE_EDITOR_DIR')) {
    define('WN_LIVE_EDITOR_DIR', plugin_dir_path(__FILE__));
    define('WN_LIVE_EDITOR_URL', plugin_dir_url(__FILE__));
    define('WN_LIVE_EDITOR_VERSION', '4.0.1');
    define('WN_LIVE_EDITOR_BASENAME', plugin_basename(__FILE__));

    // Versão dos CSS/JS nas URLs (?ver=): muda sempre que um ficheiro do editor muda,
    // para o navegador, a CDN e a cache do alojamento nunca servirem ficheiros antigos.
    define('WN_LIVE_EDITOR_ASSET_VER', (static function () {
        $latest = 0;
        foreach (['assets/*.css', 'assets/*.js'] as $pattern) {
            foreach ((array) glob(plugin_dir_path(__FILE__) . $pattern) as $file) {
                $latest = max($latest, (int) @filemtime($file));
            }
        }
        return WN_LIVE_EDITOR_VERSION . '.' . $latest;
    })());

    require_once WN_LIVE_EDITOR_DIR . 'includes/class-live-editor.php';

    register_activation_hook(__FILE__, [WN_Live_Editor::class, 'activate']);

    add_action('plugins_loaded', [WN_Live_Editor::class, 'init']);
}
