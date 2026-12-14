# WP Lite UI — Live Editor

Editor visual de páginas no front-end do WordPress: textos, imagens, links, dados dos posts, listas de CPT e estilos, editados diretamente no site. **Não altera a interface do painel do WordPress** (wp-admin, login, menus e editores ficam como de origem).

A partir da versão 3.0.0 o plugin contém só o Live Editor. A interface moderna do painel, Gerir Acessos, a proteção da conta do dono, o editor de código de temas/plugins, as pastas da biblioteca de média e a tela de login personalizada foram removidos.

## Editor ao vivo

1. Entre no WordPress e abra qualquer página do site (front-end).
2. Clique no lápis flutuante no lado direito, centrado verticalmente.
3. Passe o mouse para ver os elementos editáveis e clique em um deles.
4. No separador **Conteúdo**, o painel adapta-se ao elemento:
   - **Texto**: edição direta com negrito/itálico;
   - **Link**: texto, URL (com sugestão de páginas do site) e abrir numa nova aba;
   - **Botão**: texto do botão;
   - **Imagem**: trocar pela Biblioteca de Média, URL, alt e título (o alt de imagens `wp-image-ID` também é atualizado no anexo);
   - **Bloco**: lista dos textos, links e imagens internos para escolher o que editar.

   O separador **HTML** continua disponível para edição avançada. A pré-visualização é imediata; clique em **Salvar**.

### Dados reais do post

Quando o elemento pertence a um post (inclui CPTs), o painel mostra **Dados do post** e grava no próprio post, não num patch — a alteração aparece em todas as páginas onde o conteúdo é exibido.

- Deteção automática: classe `post-ID` (de `post_class()`), `.entry-title`/`.wp-block-post-title` (título), `.entry-summary`/`.wp-block-post-excerpt` (resumo) e `img.wp-post-image` (imagem destacada).
- Marcação explícita nos templates (recomendado para temas próprios):

```php
<article <?php post_class(); ?> data-wn-post="<?php the_ID(); ?>">
    <h2 data-wn-field="title"><?php the_title(); ?></h2>
    <span data-wn-field="meta:preco"><?php echo esc_html(rwmb_meta('preco')); ?></span>
</article>
```

- Campos editáveis: título, resumo, imagem destacada e campos **Meta Box** dos tipos `text`, `textarea`, `wysiwyg`, `url`, `email`, `number`, `select`, `checkbox` e `single_image` (sem clones/múltiplos). Outros campos podem ser declarados pelo filtro `wn_live_editor_post_fields`.
- Exige a capacidade do editor ao vivo **e** `edit_post` para o post em causa.

### Listas e galerias

- **Listas de posts/CPTs**: ao selecionar uma listagem (ou um dos seus itens) aparece o cartão **Lista** com:
  - **+ Adicionar** — cria um item real (título, resumo, imagem destacada, campos Meta Box; publicado ou rascunho) e recarrega só aquele bloco;
  - **↑ ↓** — reordena (grava `menu_order` ao clicar em Salvar; só tem efeito se a query ordenar por `menu_order`);
  - **✕** — move para a lixeira (reversível em *Lixeira*).
- Deteção: contentor com `data-wn-list="tipo"` (recomendado, funciona mesmo com a lista vazia) ou, automaticamente, um contentor cujos filhos diretos usam `post_class()` do mesmo tipo.
- Temas sem `post_class()`: os links de cada cartão (título, "ver mais"…) são convertidos no post correspondente; se pelo menos dois cartões apontarem para posts do mesmo tipo, o bloco é tratado como lista.
- Em último caso, em qualquer bloco, use **"Este bloco é uma lista de conteúdos?"** e escolha o tipo para poder adicionar itens.

```php
<div class="grid-produtos" data-wn-list="produto">
    <?php while ($q->have_posts()) : $q->the_post(); ?>
        <article <?php post_class(); ?>>…</article>
    <?php endwhile; ?>
</div>
```

- **Galerias HTML** (`.wp-block-gallery`, `.gallery` ou `[data-wn-gallery]`): adicionar imagens da Biblioteca de Média, remover e reordenar — guardado como HTML desta página.
- **Galerias Meta Box** (`image_advanced`): editadas no cartão do post e gravadas no próprio post; o bloco com `data-wn-field="meta:campo"` é recarregado depois de salvar.
- Criar exige `create_posts` do tipo (publicar exige `publish_posts`); remover exige `delete_post`.
5. Para desfazer uma edição guardada, abra o mesmo elemento e use **Reverter edição**.

### Edições de modelo (todos os singles de um tipo)

Num single de um post ou CPT (ex.: `single-produto`), o painel mostra **Aplicar a: Só esta página / Todos os singles de Produto**. A segunda opção guarda a edição para o tipo de conteúdo e aplica-a em todos os singles desse tipo — útil para textos fixos do template (títulos de secção, rótulos, textos de botões).

- Proteção: a edição só substitui o elemento onde o HTML original for **idêntico** ao do single onde foi feita. Se o bloco tiver dados próprios do post (nome, preço, campos), nos outros singles fica intacto.
- A opção fica desativada quando o bloco contém o título, o resumo ou a imagem destacada do post.
- Uma edição "Só esta página" sobrepõe-se à do modelo apenas nessa página; reverter a edição do modelo afeta todos os singles.
- Exige `edit_others_posts` do tipo de conteúdo. Páginas (`page`) ficam de fora: cada uma é única.

### Separador Style (CSS visual)

- Mostra as propriedades CSS do elemento como num editor de design: Layout (W/H com Auto/Fixed/Fill/Fit, mín./máx., posição, clip, display, z-index), Flex/Grid (direção, grelha de alinhamento 3×3, gap, wrap, colunas), Espaçamento, Radius, Blending, Tipografia, Fill, Outline, Border, Shadow, Inner shadow e Filters.
- Os valores lidos são os reais (`getComputedStyle`); arrastar o rótulo de um campo altera o valor, ↑/↓ incrementam (Shift ×10). Um ponto azul marca as propriedades definidas.
- **Aplicar a** uma classe/id (ex.: `.rail__title`): grava no **CSS adicional** do tema (Aparência → Personalizar), num bloco delimitado por `/* wp-lite-ui:start */ … /* wp-lite-ui:end */`. O CSS escrito à mão fora do bloco é preservado. Requer a capacidade `edit_css`. As regras são prefixadas com `:root` para vencer a maioria das regras do tema.
- **Só este elemento**: grava como `style="…"` no elemento, no patch da página.


Por padrão, apenas usuários com `manage_options` (administradores) veem o editor. Para liberar para editores, adicione ao `wp-config.php` ou a um plugin de funções:

```php
add_filter('wn_live_editor_capability', function () {
    return 'edit_pages';
});
```

Scripts, iframes, objetos e atributos de evento (`onclick`, etc.) são removidos do HTML guardado. O editor aplica as edições no navegador de cada visitante, preservando o restante do HTML gerado pelo tema.


**Pegas de tamanho:** o elemento selecionado tem pegas à direita, em baixo e no canto. Arrastar muda a largura e a altura em passos de 4 px, com as medidas à vista, e grava pelo alcance escolhido no Style (classe ou só este elemento). A largura leva `max-width: 100%` para não transbordar no telemóvel e a altura é gravada como `min-height` para o conteúdo nunca ficar cortado.

## Instalação

Envie a pasta `wp-lite-ui` (compactada em .zip) em **Plugins → Adicionar plugin → Enviar plugin**.

Ao atualizar de uma versão 2.x, substitua a pasta inteira: os ficheiros da interface do painel deixam de existir. As edições ao vivo já guardadas continuam a funcionar.

## Remoção de dados

Ao excluir o plugin, os dados (edições ao vivo e a tabela de acessos das versões 2.x) só são apagados se `WP_LITE_UI_REMOVE_DATA` estiver definida como `true` no `wp-config.php`.
