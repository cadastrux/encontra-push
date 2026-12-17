<?php
/**
 * Carregamento do front-end de inscricao.
 *
 * @package EncontraPush
 */

defined( 'ABSPATH' ) || exit;

/**
 * Secoes 19 (solicitacao de permissao), 20 (iOS) e 115 (suporte do navegador).
 */
class Encontra_Push_Frontend {

	public function __construct(
		private Encontra_Push_Settings $settings,
		private Encontra_Push_Widget $widget,
		private Encontra_Push_Url_Rules $url_rules
	) {}

	public function register(): void {
		add_action( 'wp_enqueue_scripts', array( $this, 'enqueue' ) );

		/*
		 * Devolve o ?ver= que outro plugin ou o tema tiraram.
		 *
		 * O enqueue abaixo ja informa a versao, e o WordPress a imprime como
		 * ?ver=1.0.21. Mas a otimizacao "remover query strings de recursos
		 * estaticos" — presente em varios plugins de velocidade e em muitos
		 * temas — apaga esse trecho achando que ajuda o cache. Ajuda: o arquivo
		 * passa a ser cacheado para sempre, inclusive quando muda.
		 *
		 * O efeito observado foi caro e silencioso: o servidor servia o
		 * subscribe.js novo com Cache-Control de um ano e sem query, e os
		 * navegadores que ja tinham o antigo seguiam com ele. Resultado:
		 * inscricoes entrando sem client_id semanas depois da atualizacao, sem
		 * nada acusando — o painel so via o sintoma.
		 *
		 * Prioridade maxima para rodar DEPOIS de quem remove. Nao e a preve: um
		 * removedor que tambem rode em PHP_INT_MAX venceria. E a defesa
		 * proporcional ao problema, sem inventar rota nova para um arquivo
		 * estatico.
		 */
		add_filter( 'script_loader_src', array( $this, 'keep_version' ), PHP_INT_MAX, 2 );
		add_filter( 'style_loader_src', array( $this, 'keep_version' ), PHP_INT_MAX, 2 );
		add_action( 'wp_head', array( $this, 'manifest_link' ), 2 );
		add_action( 'init', array( $this, 'manifest_route' ) );
	}

	/**
	 * Garante o ?ver= nos NOSSOS arquivos, e so neles.
	 *
	 * Mexer no que e dos outros seria desfazer uma escolha do site. Aqui o
	 * alcance e o proprio plugin, onde a versao nao e enfeite: ela e o unico
	 * jeito de um navegador saber que o script mudou.
	 *
	 * @param string $src    URL do recurso.
	 * @param string $handle Identificador registrado.
	 */
	public function keep_version( $src, $handle ): string {
		$src = (string) $src;

		if ( 'encontra-push' !== $handle ) {
			return $src;
		}

		// Ja tem versao: nada a fazer.
		if ( false !== strpos( $src, 'ver=' ) ) {
			return $src;
		}

		return add_query_arg( 'ver', ENCONTRA_PUSH_VERSION, $src );
	}

	public function enqueue(): void {
		if ( ! $this->settings->is_connected() ) {
			return;
		}

		$prompt = $this->settings->prompt_config();
		$widget = $this->widget->client_config();

		/*
		 * A regra por URL e resolvida aqui, no servidor, e nao no navegador.
		 *
		 * Duas razoes. A pagina ja e cacheada por URL, entao cada endereco
		 * guarda o HTML com a SUA regra ja aplicada — nao ha o que dar errado
		 * com cache. E o visitante recebe so os campos da pagina em que esta,
		 * em vez da lista inteira de regras do site em toda pageview.
		 */
		$overrides = $this->url_rules->overrides_for_current();

		/*
		 * O modo que vale e o da regra, quando ela mexe nele. Sem isto, uma
		 * regra que desliga o convite numa pagina ainda carregaria o script, e
		 * uma que LIGA o convite num site com o convite desligado nao
		 * carregaria nada — e nunca funcionaria.
		 */
		$modo = (string) ( $overrides['mode'] ?? $prompt['mode'] ?? '' );

		// Convite desligado E sino desligado: nada a carregar. Com o sino
		// ligado, o script vem mesmo sem o convite automatico.
		if ( 'disabled' === $modo && null === $widget ) {
			return;
		}

		wp_enqueue_style(
			'encontra-push',
			ENCONTRA_PUSH_URL . 'assets/css/prompt.css',
			array(),
			ENCONTRA_PUSH_VERSION
		);

		wp_enqueue_script(
			'encontra-push',
			ENCONTRA_PUSH_URL . 'assets/js/subscribe.js',
			array(),
			ENCONTRA_PUSH_VERSION,
			true
		);

		wp_localize_script(
			'encontra-push',
			'EncontraPush',
			array(
				'vapidPublicKey'  => $this->settings->vapid_public_key(),
				'serviceWorker'   => home_url( '/' . ENCONTRA_PUSH_SW_PATH ),
				'integrationMode' => $this->settings->integration_mode(),
				'prompt'          => $prompt,
				// Campos da regra desta URL. Aplicados por ultimo, depois do
				// conjunto do aparelho — a regra e a escolha mais especifica.
				'promptOverrides' => $overrides,
				'appearance'      => $this->settings->appearance_config(),
				'widget'          => $widget,
				'endpoints'       => array(
					'subscribe'   => esc_url_raw( rest_url( 'encontra-push/v1/subscribe' ) ),
					'unsubscribe' => esc_url_raw( rest_url( 'encontra-push/v1/unsubscribe' ) ),
					'optin'       => esc_url_raw( rest_url( 'encontra-push/v1/optin' ) ),
				),
				'i18n'            => array(
					'blocked'   => __( 'As notificações foram bloqueadas no navegador. Altere a permissão nas configurações do site.', 'encontra-push' ),
					'iosSteps'  => array(
						__( 'Abra o menu Compartilhar.', 'encontra-push' ),
						__( 'Toque em "Adicionar a Tela de Início".', 'encontra-push' ),
						__( 'Abra o site pelo ícone criado.', 'encontra-push' ),
						__( 'Toque em ativar notificações.', 'encontra-push' ),
					),
					'iosTitle'  => __( 'Para ativar notificações neste dispositivo', 'encontra-push' ),
					'close'     => __( 'Fechar', 'encontra-push' ),

					/*
					 * Secao 19.4 — o navegador escondeu o pedido.
					 *
					 * Quando o Chrome entra em modo discreto, ele nao abre
					 * janela nenhuma: troca o pedido por um icone pequeno na
					 * barra de endereco, que quase ninguem percebe. A pagina
					 * nao tem como forcar a janela — mas tem como dizer onde o
					 * navegador guardou o pedido, e e o unico caminho que resta
					 * para quem quer receber.
					 *
					 * O texto nao promete nada e nao insiste: aponta o lugar.
					 */
					'hintTitle' => __( 'Falta um passo para receber', 'encontra-push' ),
					'hintBody'  => __( 'Seu navegador escondeu o pedido de permissão. Clique no ícone de sino ou de cadeado na barra de endereço e escolha "Permitir" para as notificações.', 'encontra-push' ),

					/*
					 * Secao 19.5 — modal de captura.
					 *
					 * Acompanha o pedido nativo que acabou de abrir. A janela
					 * do navegador nasce longe de onde a pessoa estava
					 * lendo — no alto, colada ao endereco — e quem nao a
					 * percebe simplesmente volta ao texto. O cartao leva o
					 * olho ate la e diz o que clicar.
					 *
					 * Diferente da dica acima, que so aparece quando o pedido
					 * NAO abriu: aquela manda procurar o icone; esta aponta
					 * para a janela que esta na tela agora.
					 */
					/*
					 * Secao 19.6 — Modal Seta.
					 *
					 * A frase vai partida em tres porque "Permitir" aparece
					 * destacado em amarelo. Montar isso com HTML dentro de uma
					 * string traduzivel abriria a porta para um tradutor (ou um
					 * site) injetar marcacao; em tres pedacos, cada um entra
					 * como texto puro e so a cor muda.
					 */
					'arrowBefore' => __( 'Para autorizar, clique em ', 'encontra-push' ),
					'arrowButton' => __( 'Permitir', 'encontra-push' ),
					'arrowAfter'  => __( ' na parte superior da tela', 'encontra-push' ),

					/*
					 * No computador o Modal Seta vira um cartao no canto, com
					 * seta curva mirando o sino da barra de endereco. Alvo
					 * diferente, recado diferente: la o botao se chama
					 * "Permitir" e ocupa a largura; aqui e um icone de 16px.
					 */
					'arrowDeskTitle' => __( 'Vamos manter contato!', 'encontra-push' ),
					'arrowDeskBody'  => __( 'Clique no sino para receber as nossas notificações', 'encontra-push' ),
					'arrowDeskNote'  => __( 'Ao permitir, você receberá as novidades publicadas neste site. Pode cancelar quando quiser.', 'encontra-push' ),

					'captureTitle' => __( 'Confirme no navegador', 'encontra-push' ),
					'captureBody'  => __( 'Clique em "Permitir" no aviso do navegador, perto do endereço do site, para receber as notificações.', 'encontra-push' ),
				),
			)
		);
	}

	/* --------------------------------------------------------- Manifest -- */

	/**
	 * Secao 20.1 — manifest para o cenario de Web App instalado no iOS.
	 *
	 * Regra explicita da especificacao: se outro plugin ou tema ja fornece um
	 * manifest, NÃO substituir. Uma instalacao com PWA proprio perderia a
	 * identidade do app se sobrescrevessemos.
	 */
	public function manifest_link(): void {
		if ( ! $this->settings->is_connected() || $this->has_external_manifest() ) {
			return;
		}

		printf(
			'<link rel="manifest" href="%s">' . "\n",
			esc_url( home_url( '/encontra-push-manifest.json' ) )
		);
	}

	public function manifest_route(): void {
		add_rewrite_rule( '^encontra-push-manifest\.json$', 'index.php?encontra_push_manifest=1', 'top' );

		add_filter(
			'query_vars',
			static function ( array $vars ): array {
				$vars[] = 'encontra_push_manifest';

				return $vars;
			}
		);

		add_action(
			'parse_request',
			function ( WP $wp ): void {
				if ( empty( $wp->query_vars['encontra_push_manifest'] ) ) {
					return;
				}

				$icon = get_site_icon_url( 512 );

				status_header( 200 );
				header( 'Content-Type: application/manifest+json; charset=UTF-8' );

				echo wp_json_encode(
					array(
						'id'         => '/',
						'name'       => get_bloginfo( 'name' ),
						'short_name' => mb_substr( get_bloginfo( 'name' ), 0, 12 ),
						'start_url'  => '/',
						'display'    => 'standalone',
						'icons'      => $icon
							? array(
								array(
									'src'   => $icon,
									'sizes' => '512x512',
									'type'  => 'image/png',
								),
							)
							: array(),
					),
					JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE
				);

				exit;
			}
		);
	}

	/**
	 * Detecta manifest ja declarado por tema ou outro plugin de PWA.
	 */
	private function has_external_manifest(): bool {
		if ( has_action( 'wp_head', 'wp_site_icon' ) && function_exists( 'pwa_manifest_link' ) ) {
			return true;
		}

		/**
		 * Permite ao site informar que ja tem manifest proprio.
		 */
		return (bool) apply_filters( 'encontra_push_has_external_manifest', false );
	}
}
