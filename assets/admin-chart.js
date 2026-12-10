/**
 * Soul UI — Hover dos gráficos de visitas (.dx-plot)
 * Linha vertical, pontos e tooltip com data, visualizações e visitantes.
 * Delegado no documento: vale para o painel, a página do Analytics e PJAX.
 */
(function () {
    'use strict';

    function fmt(n) {
        try { return Number(n).toLocaleString(document.documentElement.lang || 'pt-BR'); } catch (e) { return String(n); }
    }

    function setup(plot) {
        if (plot._dx) return plot._dx;
        var pts;
        try { pts = JSON.parse(plot.getAttribute('data-points') || '[]'); } catch (e) { pts = []; }
        var ui = document.createElement('div');
        ui.className = 'dx-hover';
        ui.innerHTML = '<span class="dx-hover-line"></span><span class="dx-dot dx-dot-v"></span><span class="dx-dot dx-dot-u"></span>' +
            '<div class="dx-tip"><div class="dx-tip-date"></div><div class="dx-tip-row"><i class="dx-legend-views"></i>Visualizações<b class="dx-tip-v"></b></div>' +
            '<div class="dx-tip-row"><i class="dx-legend-visitors"></i>Visitantes<b class="dx-tip-u"></b></div></div>';
        plot.appendChild(ui);
        plot._dx = { pts: pts, ui: ui };
        return plot._dx;
    }

    function show(plot, clientX) {
        var st = setup(plot);
        if (!st.pts.length) return;
        var svg = plot.querySelector('.dx-svg');
        var r = svg.getBoundingClientRect();
        var xp = (clientX - r.left) / r.width * 100;
        var best = st.pts[0];
        st.pts.forEach(function (p) { if (Math.abs(p.x - xp) < Math.abs(best.x - xp)) best = p; });

        var ui = st.ui;
        ui.style.height = r.height + 'px';
        ui.classList.add('is-on');
        ui.querySelector('.dx-hover-line').style.left = best.x + '%';
        var dv = ui.querySelector('.dx-dot-v'), du = ui.querySelector('.dx-dot-u');
        dv.style.left = du.style.left = best.x + '%';
        dv.style.top = best.yv + '%';
        du.style.top = best.yu + '%';
        ui.querySelector('.dx-tip-date').textContent = best.l;
        ui.querySelector('.dx-tip-v').textContent = fmt(best.v);
        ui.querySelector('.dx-tip-u').textContent = fmt(best.u);
        var tip = ui.querySelector('.dx-tip');
        tip.classList.toggle('is-left', best.x > 60);
        tip.style.left = best.x + '%';
    }

    document.addEventListener('mousemove', function (e) {
        var plot = e.target.closest && e.target.closest('.dx-plot');
        document.querySelectorAll('.dx-hover.is-on').forEach(function (h) {
            if (!plot || !plot.contains(h)) h.classList.remove('is-on');
        });
        if (plot) show(plot, e.clientX);
    });
    document.addEventListener('mouseleave', function () {
        document.querySelectorAll('.dx-hover.is-on').forEach(function (h) { h.classList.remove('is-on'); });
    });
    document.addEventListener('touchstart', function (e) {
        var plot = e.target.closest && e.target.closest('.dx-plot');
        if (plot && e.touches[0]) show(plot, e.touches[0].clientX);
    }, { passive: true });
})();
