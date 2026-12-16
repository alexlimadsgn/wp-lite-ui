# WP Lite UI — Live Editor

Editor simples no front-end do WordPress, pensado para o cliente final: reescrever os textos da página no próprio sítio, trocar imagens e criar ou editar itens de CPT e categorias numa janela. **Não altera a interface do painel do WordPress.**

A partir da versão 4.0.0 não há painel lateral, código HTML, estilos nem reordenação de listas. Desde a 4.2.0, as imagens das secções também se trocam.

## Como se usa

1. Com sessão iniciada, abra uma página do site e clique no lápis à direita (ou Alt+E).
2. **Textos:** clique num texto e escreva.
   - Grava sozinho ao sair do texto, com Enter (títulos, links e botões) ou com Ctrl+S.
   - Num parágrafo, Enter muda de linha. Esc cancela.
   - O aviso "Texto guardado" permite **Anular**. Ao reabrir um texto alterado aparece **Repor texto original**.
3. **Imagens das secções:** clique numa imagem (ou no fundo de uma secção) e escolha outra na Biblioteca de Média.
   - Grava logo, só nesta página. O aviso permite **Anular**; ao passar o rato numa imagem trocada aparece **Repor imagem original**.
4. **Itens de CPT:** passe o rato numa lista.
   - O **+** azul abre a janela "Novo item".
   - Clicar num cartão abre a mesma janela preenchida. Também permite mover o item para o lixo.
   - Depois de guardar, a página recarrega no mesmo ponto, com a edição ligada.

Os links não navegam enquanto a edição está ligada. Setas de sliders, separadores e acordeões sem texto próprio continuam a funcionar.

## Onde fica guardado

- **Textos da página:** numa tabela própria (`wn_live_edits`), reaplicados no navegador de cada visitante. As edições de versões anteriores continuam a aparecer.
- **Imagens das secções:** na mesma tabela, também só nessa página. O ficheiro original do tema não é alterado.
- **Título, resumo e campos do post:** no próprio post, por isso mudam em todo o site.
- **Textos fixos de um single:** depois de guardar, **Aplicar a todos** leva o texto a todos os singles do mesmo tipo onde o elemento original seja idêntico. Exige `edit_others_posts`.
- **Estilos do antigo separador Style:** continuam no CSS adicional (Aparência → Personalizar), onde podem ser editados.

## Como as listas de CPT são reconhecidas

Um bloco é uma lista quando pelo menos dois dos seus filhos mostram posts diferentes do mesmo tipo. O editor descobre-o pelo `post_class()`, pelo título ou imagem destacada dos posts que o tema mostrou, e pelos links dos cartões. Menus e páginas ficam de fora.

Para garantir o reconhecimento, inclusive com a lista vazia, marque o template:

```php
<div class="grelha" data-wn-list="projeto">
    <?php while ($q->have_posts()) : $q->the_post(); ?>
        <article data-wn-post="<?php the_ID(); ?>">…</article>
    <?php endwhile; ?>
</div>
```

Num single, `data-wn-field` liga um texto ao campo do post:

```php
<h1 data-wn-field="title"><?php the_title(); ?></h1>
<span data-wn-field="meta:preco"><?php echo esc_html(rwmb_meta('preco')); ?></span>
```

### Imagens das secções

- São trocáveis as imagens `<img>` e os fundos CSS postos no próprio elemento. Os gradientes por cima mantêm-se.
- A imagem nova ocupa o espaço da antiga; com outras proporções, pode ser cortada.
- Ficam de fora o cabeçalho, o rodapé e os menus (mudariam só numa página), as imagens com menos de 40 px, os fundos em `::before`/`::after` ou no `<body>`, os vídeos e os SVG embutidos.
- Se a página mudar e a imagem original já não estiver no mesmo sítio, a troca segue essa imagem ou deixa de se aplicar. Nos fundos conta só a posição.
- A troca é feita no navegador: a imagem antiga pode aparecer por instantes.

### Imagens de um single

Na página de um post, clicar numa imagem abre a janela desse post, já no campo da imagem. Se o tema mostrar uma imagem provisória, a janela indica o primeiro campo de imagem vazio (normalmente a imagem destacada). Se for uma imagem fixa do tema, **Trocar só nesta página** muda-a sem mexer no post. Ficam de fora o cabeçalho, o rodapé, os menus, as imagens com menos de 80 px e as que são links para outras páginas.

Quando o post tem um campo de imagem vazio, o topo da página (a secção com o título) mostra **Adicionar imagem**, que abre a janela nesse campo. Se houver vários vazios, escolhe primeiro o que tiver no nome banner, hero, capa, fundo ou parecido e depois a imagem destacada. A imagem só aparece se o tema mostrar esse campo.

Para indicar outro sítio, marque o template com o campo (`thumbnail` ou `meta:id_do_campo`). O elemento tem de existir na página mesmo sem imagem:

```php
<div class="banner" data-wn-image="meta:banner">…</div>
```

### Categorias e outras taxonomias

Uma secção que mostra categorias, etiquetas ou termos de uma taxonomia própria funciona como uma lista de CPT. A janela tem o nome, a descrição (mesmo que esteja vazia) e os campos Meta Box da taxonomia; o **+** cria um termo novo. As alterações ficam no próprio termo. O reconhecimento é feito pelo nome e pelo link dos termos que o tema pediu com `get_terms()`.

- Para marcar o template: `data-wn-list="minha-taxonomia"` na grelha e `data-wn-term="<?php echo $term->term_id; ?>"` em cada cartão.
- O tema tem de mostrar a descrição (`$term->description`) para ela aparecer no site.
- Um termo sem conteúdo só aparece se o tema usar `'hide_empty' => false`.
- Os termos não se apagam aqui, porque não passam pelo lixo do WordPress.
- Outros campos declaram-se pelo filtro `wn_live_editor_term_fields`.

## Campos da janela

Título, resumo, imagem destacada, conteúdo e campos **Meta Box** dos tipos `text`, `textarea`, `wysiwyg`, `url`, `email`, `number`, `select`, `radio`, `checkbox`, `switch`, `single_image`, `image_advanced` e `image_upload`, sem clones nem grupos. Outros campos (por exemplo, do ACF) podem ser declarados pelo filtro `wn_live_editor_post_fields`.

O conteúdo do post e os campos `wysiwyg` usam um editor simples: parágrafo, título, subtítulo, citação, negrito, itálico, ligação e listas. Nos tipos com editor de blocos, o conteúdo é gravado em blocos e abre normalmente no painel.

Um texto com imagens, tabelas, shortcodes, outros blocos ou estilos próprios não se edita aqui, para não perder conteúdo: a janela mostra uma ligação para o painel.

## Permissões

Por defeito, só quem tem `manage_options` vê o editor. Para o abrir a editores:

```php
add_filter('wn_live_editor_capability', function () {
    return 'edit_pages';
});
```

Editar um item exige ainda `edit_post`, criar exige `create_posts` do tipo e mover para o lixo exige `delete_post`. Sem `publish_posts`, o item novo fica como rascunho. Scripts, iframes e atributos de evento são removidos do que é gravado.

## Instalação

Envie a pasta `wp-lite-ui` (em .zip) em **Plugins → Adicionar plugin → Enviar plugin**. Ao atualizar, substitua a pasta inteira.

## Remoção de dados

Ao excluir o plugin, os dados só são apagados se `WP_LITE_UI_REMOVE_DATA` estiver definida como `true` no `wp-config.php`.
