<?php
/**
 * Soul UI — funções compartilhadas entre os módulos.
 */

defined('ABSPATH') || exit;

if (!function_exists('soul_ui_get_client_ip')) {

    /**
     * Verifica se um IP pertence a uma faixa (IP exato ou CIDR, IPv4 ou IPv6).
     */
    function soul_ui_ip_in_range(string $ip, string $range): bool
    {
        $parts  = explode('/', trim($range), 2);
        $ip_bin = filter_var($ip, FILTER_VALIDATE_IP) ? inet_pton($ip) : false;
        $net    = filter_var($parts[0], FILTER_VALIDATE_IP) ? inet_pton($parts[0]) : false;

        if ($ip_bin === false || $net === false || strlen($ip_bin) !== strlen($net)) {
            return false;
        }

        $max = strlen($net) * 8;
        if (isset($parts[1]) && !ctype_digit($parts[1])) {
            return false;
        }
        $bits = isset($parts[1]) ? (int) $parts[1] : $max;
        if ($bits > $max) {
            return false;
        }

        $bytes = intdiv($bits, 8);
        if (substr($ip_bin, 0, $bytes) !== substr($net, 0, $bytes)) {
            return false;
        }

        $rest = $bits % 8;
        if ($rest === 0) {
            return true;
        }
        $mask = (0xff << (8 - $rest)) & 0xff;

        return (ord($ip_bin[$bytes]) & $mask) === (ord($net[$bytes]) & $mask);
    }

    /**
     * Proxies confiáveis, definidos no wp-config.php. Exemplo:
     * define('SOUL_UI_TRUSTED_PROXIES', '10.0.0.5, 173.245.48.0/20');
     */
    function soul_ui_is_trusted_proxy(string $ip): bool
    {
        $proxies = defined('SOUL_UI_TRUSTED_PROXIES') ? SOUL_UI_TRUSTED_PROXIES : array();
        if (is_string($proxies)) {
            $proxies = explode(',', $proxies);
        }
        $proxies = apply_filters('soul_ui_trusted_proxies', (array) $proxies);

        foreach ((array) $proxies as $range) {
            if (soul_ui_ip_in_range($ip, (string) $range)) {
                return true;
            }
        }

        return false;
    }

    /**
     * IP do visitante. Usa REMOTE_ADDR; o cabeçalho do proxy só vale quando a conexão
     * vem de um proxy confiável. O cabeçalho padrão é X-Forwarded-For; para Cloudflare:
     * define('SOUL_UI_PROXY_HEADER', 'HTTP_CF_CONNECTING_IP');
     */
    function soul_ui_get_client_ip(): string
    {
        $remote = isset($_SERVER['REMOTE_ADDR']) ? trim((string) $_SERVER['REMOTE_ADDR']) : '';
        if (!filter_var($remote, FILTER_VALIDATE_IP)) {
            return '';
        }
        if (!soul_ui_is_trusted_proxy($remote)) {
            return $remote;
        }

        $header = defined('SOUL_UI_PROXY_HEADER') ? SOUL_UI_PROXY_HEADER : 'HTTP_X_FORWARDED_FOR';
        if (empty($_SERVER[$header])) {
            return $remote;
        }

        // Lê da direita para a esquerda: o começo da lista é controlado pelo visitante.
        $chain = array_reverse(array_map('trim', explode(',', (string) $_SERVER[$header])));
        $client = $remote;
        foreach ($chain as $ip) {
            if (!filter_var($ip, FILTER_VALIDATE_IP)) {
                break;
            }
            $client = $ip;
            if (!soul_ui_is_trusted_proxy($ip)) {
                break;
            }
        }

        return $client;
    }

    /**
     * Aceita somente cores CSS em formato hexadecimal, rgb(a) ou hsl(a).
     * Qualquer outro valor vira string vazia.
     */
    function soul_ui_sanitize_color($value): string
    {
        if (!is_string($value)) {
            return '';
        }
        $value = trim($value);

        if (preg_match('/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i', $value)) {
            return $value;
        }
        if (preg_match('/^(?:rgb|hsl)a?\(\s*[0-9.%,\s\/deg-]+\)$/i', $value)) {
            return $value;
        }
        if (strtolower($value) === 'transparent') {
            return $value;
        }

        return '';
    }
}
