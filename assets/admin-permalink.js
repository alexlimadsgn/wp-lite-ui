/**
 * Soul UI — Garante o endereço (permalink) abaixo do título em posts novos.
 * O WordPress só o mostra depois do salvamento automático; se ele não vier,
 * pedimos o endereço com a mesma chamada AJAX do WordPress (sample-permalink).
 */
(function ($) {
    'use strict';
    if (!$) return;

    $(function () {
        var $title = $('#title'), $box = $('#edit-slug-box');
        if (!$title.length || !$box.length || !$('#samplepermalinknonce').length) return;

        var timer = null;
        function fill() {
            if (!$title.val() || $box.children().length) return;
            $.post(window.ajaxurl || 'admin-ajax.php', {
                action: 'sample-permalink',
                post_id: $('#post_ID').val() || 0,
                new_title: $title.val(),
                samplepermalinknonce: $('#samplepermalinknonce').val()
            }, function (data) {
                if (data && data !== '-1' && !$box.children().length) {
                    $box.html(data);
                    $(document).trigger('wn-permalink-filled');
                }
            });
        }

        $title.on('blur', function () {
            clearTimeout(timer);
            // Dá tempo ao salvamento automático do WordPress; só entra se ele não preencher.
            timer = setTimeout(fill, 2500);
        });
    });
})(window.jQuery);
