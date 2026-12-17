/* =========================================================================
   Encontra Push — captura de assinantes no front-end.

   Seções 19 (solicitação de permissão), 20 (iOS/iPadOS), 113 a 115.

   Principio que organiza este arquivo: a chamada NATIVA de permissão só
   acontece depois de um clique do usuário no nosso pré-prompt. Chamar
   Notification.requestPermission() no carregamento da página é a maneira mais
   rápida de perder a origem — o Chrome passa a bloquear o prompt em sites com
   taxa alta de recusa, e a decisão é por domínio, sem volta fácil.
   ========================================================================= */

(function () {
    'use strict';

    /*
     * Diagnóstico no console do navegador (F12 > Console, filtro "Encontra").
     *
     * Toda falha de inscrição era silenciosa: o visitante concedia a
     * permissão, nada chegava ao painel, e não havia como saber por que.
     * Cada desistencia agora deixa uma linha explicando o motivo.
     *
     * A primeira linha ("carregado") também responde a uma pergunta comum:
     * se ELA não aparece, o script nem está na página — quase sempre cache
     * de página servindo uma versão anterior a conexão do plugin.
     */
    function log(message, detail) {
        try {
            if (detail !== undefined) {
                console.info('[Encontra Push] ' + message, detail);
            } else {
                console.info('[Encontra Push] ' + message);
            }
        } catch (e) { /* console indisponível */ }
    }

    var config = window.EncontraPush;

    if (!config || !config.vapidPublicKey) {
        log('sem chave VAPID na configuração da página; o plugin ainda não está conectado ao painel ou a página veio de um cache antigo.');

        return;
    }

    log('carregado (modo ' + config.integrationMode + ', permissão atual: '
        + ('Notification' in window ? Notification.permission : 'indisponível') + ').');

    var STORAGE_PREFIX = 'encontra_push_';

    /* ------------------------------------------------ deteccao de suporte */

    /*
     * Seção 115: feature detection, nunca user-agent. O navegador que não
     * suporta simplesmente não vê CTA nenhum — mostrar um botão que não
     * funciona é pior do que não mostrar nada.
     */
    var supported =
        'serviceWorker' in navigator &&
        'PushManager' in window &&
        'Notification' in window;

    if (!supported) {
        log('este navegador não oferece Web Push neste contexto (no iPhone/iPad, só com o site instalado na Tela de Início).');
        onReady(initWidget);
        maybeShowIosGuide();
        return;
    }

    if (Notification.permission === 'denied') {
        log('notificações bloqueadas neste navegador; o pré-prompt não será exibido.');
    }

    /* --------------------------------------------------------- utilidades */

    function store(key, value) {
        try {
            localStorage.setItem(STORAGE_PREFIX + key, String(value));
        } catch (e) {
            // Seção 19.3: cai para cookie first-party quando o localStorage
            // está bloqueado (modo anônimo, políticas restritivas).
            document.cookie =
                STORAGE_PREFIX + key + '=' + encodeURIComponent(String(value)) +
                ';path=/;max-age=' + 60 * 60 * 24 * 365 + ';SameSite=Lax';
        }
    }

    function read(key) {
        try {
            var value = localStorage.getItem(STORAGE_PREFIX + key);
            if (value !== null) return value;
        } catch (e) { /* segue para o cookie */ }

        var match = document.cookie.match(new RegExp('(^|; )' + STORAGE_PREFIX + key + '=([^;]*)'));

        return match ? decodeURIComponent(match[2]) : null;
    }

    /**
     * Identificador deste navegador, estavel entre trocas de endpoint.
     *
     * O endpoint do push NAO e estavel: muda quando a pessoa cancela e volta,
     * quando a chave VAPID do site gira, quando o Chrome renova o token do
     * FCM. Como a identidade no painel era o endpoint, cada troca criava um
     * assinante novo e o anterior ficava ativo para sempre — o endpoint velho
     * costuma seguir valido no Push Service, entao o 410 que o aposentaria
     * nunca chegava. Dai a base inflada e a mesma pessoa recebendo duas vezes.
     *
     * Isto nao identifica a PESSOA: e um numero aleatorio, preso a este site,
     * que serve so para dizer "estes dois endpoints sao do mesmo navegador".
     * Limpar os dados do site o descarta, e a linha antiga fica orfa — igual
     * ao que ja acontecia, nunca pior.
     */
    function clientId() {
        var atual = read('client_id');

        if (atual && /^[a-f0-9]{32}$/.test(atual)) {
            return atual;
        }

        var novo = '';

        // crypto.randomUUID nao existe em todo navegador que ainda recebe push.
        if (window.crypto && window.crypto.getRandomValues) {
            var bytes = new Uint8Array(16);
            window.crypto.getRandomValues(bytes);

            for (var i = 0; i < bytes.length; i++) {
                novo += (bytes[i] + 0x100).toString(16).slice(1);
            }
        } else {
            // Sem crypto o valor so precisa nao colidir com o do vizinho.
            for (var j = 0; j < 32; j++) {
                novo += Math.floor(Math.random() * 16).toString(16);
            }
        }

        store('client_id', novo);

        return novo;
    }

    function deviceType() {
        if (/iPad|Tablet/i.test(navigator.userAgent)) return 'tablet';
        if (/Mobi|iPhone|Android.*Mobile/i.test(navigator.userAgent)) return 'mobile';
        return 'desktop';
    }

    function isMobile() {
        return deviceType() !== 'desktop';
    }

    /*
     * Configuração resolvida para o aparelho atual.
     *
     * O que esta na raiz de `prompt` e de `appearance` e o conjunto do
     * desktop — era o formato antes de existir configuração por aparelho, e
     * manter assim significa que nenhum site muda de comportamento ao
     * atualizar. O conjunto do celular vive em `mobile_settings` e, quando
     * existe, sobrescreve o da raiz.
     *
     * A sobreposição (em vez de troca) importa: se um dia um campo novo for
     * acrescentado e o conjunto do celular tiver sido gravado antes dele, o
     * campo cai no valor do desktop em vez de virar indefinido.
     */
    function forDevice(group) {
        var mobile = group && group.mobile_settings;

        if (!isMobile() || !mobile) {
            return group || {};
        }

        return sobrepor(group, mobile);
    }

    /** Cópia de `base` com os campos de `extra` por cima. Nenhum é alterado. */
    function sobrepor(base, extra) {
        var out = {};
        var key;

        for (key in base) {
            if (Object.prototype.hasOwnProperty.call(base, key)) out[key] = base[key];
        }

        for (key in extra) {
            if (Object.prototype.hasOwnProperty.call(extra, key)) out[key] = extra[key];
        }

        return out;
    }

    /*
     * Camadas, da mais geral para a mais específica:
     *
     *   1. `prompt`                — a configuração do site (desktop);
     *   2. `prompt.mobile_settings` — o conjunto do celular, se houver;
     *   3. `promptOverrides`        — a regra da URL desta página.
     *
     * A regra vem por último de propósito: ela é a escolha mais específica que
     * o operador fez, e tem de valer tanto no desktop quanto no celular. O PHP
     * já mandou só os campos que a regra preenche, então o que ela não cita
     * continua herdado — inclusive campos que ainda nem existiam quando a
     * regra foi criada.
     */
    function promptConfig() {
        return sobrepor(forDevice(config.prompt), config.promptOverrides || {});
    }

    function appearanceConfig() {
        return forDevice(config.appearance);
    }

    function report(event) {
        // Seção 112: contadores do funil de opt-in, sempre agregados.
        try {
            fetch(config.endpoints.optin, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ event: event, device_type: deviceType() }),
                keepalive: true,
            });
        } catch (e) { /* métrica nunca pode quebrar a inscrição */ }
    }

    function urlBase64ToUint8Array(base64String) {
        var padding = '='.repeat((4 - (base64String.length % 4)) % 4);
        var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
        var raw = window.atob(base64);
        var output = new Uint8Array(raw.length);

        for (var i = 0; i < raw.length; ++i) {
            output[i] = raw.charCodeAt(i);
        }

        return output;
    }

    /* ------------------------------------------------ elegibilidade do prompt */

    /**
     * Pode pedir agora?
     *
     * Cada "não" deixa uma linha no console dizendo qual foi.
     *
     * Antes todos os caminhos devolviam `false` calados, e o `boot()` saía sem
     * dizer nada. "Não aparece nada no site" era a reclamação mais comum e a
     * mais difícil de responder: o convite desligado, o aparelho desmarcado, a
     * permissão negada no navegador e o adiamento em curso produzem
     * exatamente o mesmo nada na tela — e só um deles é problema.
     */
    function shouldShowPrompt() {
        var prompt = promptConfig();

        if (prompt.mode === 'disabled') {
            log('convite desligado nas configurações deste site.');

            return false;
        }

        if (!prompt.desktop && !isMobile()) {
            log('convite desmarcado para desktop em "Onde aparece".');

            return false;
        }

        if (!prompt.mobile && isMobile()) {
            log('convite desmarcado para celular e tablet em "Onde aparece".');

            return false;
        }

        // Seção 113: permissão negada no navegador encerra o assunto. Insistir
        // com um botão que abre um prompt que não vai aparecer só frustra.
        if (Notification.permission === 'denied') {
            log('este navegador BLOQUEOU as notificações deste site. Nada será exibido — nem o convite, '
                + 'nem o aviso da barra de endereço. Para testar de novo, libere o site nas configurações '
                + 'do navegador (ícone à esquerda do endereço > Configurações de sites > Notificações).');

            return false;
        }

        // Já inscrito: não há o que pedir.
        if (Notification.permission === 'granted') {
            log('permissão já concedida neste navegador; não ha o que pedir.');

            return false;
        }

        // Seção 19.3: respeitar a janela de reexibição.
        var snoozeUntil = parseInt(read('snooze_until') || '0', 10);

        if (snoozeUntil && Date.now() < snoozeUntil) {
            log('adiamento em curso até ' + new Date(snoozeUntil).toLocaleString()
                + '. Para testar agora, limpe os dados do site ou use uma janela anônima.');

            return false;
        }

        return true;
    }

    function trackVisit() {
        var visits = parseInt(read('visits') || '0', 10) + 1;
        store('visits', visits);

        var pageviews = parseInt(sessionStorageGet('pageviews') || '0', 10) + 1;
        sessionStorageSet('pageviews', pageviews);

        return { visits: visits, pageviews: pageviews };
    }

    function sessionStorageGet(key) {
        try {
            return sessionStorage.getItem(STORAGE_PREFIX + key);
        } catch (e) {
            return null;
        }
    }

    function sessionStorageSet(key, value) {
        try {
            sessionStorage.setItem(STORAGE_PREFIX + key, String(value));
        } catch (e) { /* ignora */ }
    }

    /* --------------------------------------------------------- pré-prompt */

    function buildPrompt() {
        var prompt = promptConfig();
        var appearance = appearanceConfig();

        var root = document.createElement('div');
        root.className = 'ep-prompt ep-prompt--' + (prompt.position || 'top-center')
            + ' ep-prompt--theme-' + promptTheme(appearance, prompt);
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-live', 'polite');
        root.setAttribute('aria-label', prompt.title || '');

        applyAppearance(root, appearance);

        var bell = document.createElement('span');
        bell.className = 'ep-prompt__icon';
        bell.setAttribute('aria-hidden', 'true');
        bell.textContent = '🔔';

        var content = document.createElement('div');
        content.className = 'ep-prompt__content';

        var title = document.createElement('p');
        title.className = 'ep-prompt__title';
        title.textContent = prompt.title || '';

        var body = document.createElement('p');
        body.className = 'ep-prompt__body';
        body.textContent = prompt.body || '';

        content.appendChild(title);
        content.appendChild(body);

        var actions = document.createElement('div');
        actions.className = 'ep-prompt__actions';

        var decline = document.createElement('button');
        decline.type = 'button';
        decline.className = 'ep-prompt__btn ep-prompt__btn--ghost';
        decline.textContent = prompt.decline_label || 'Agora não';

        var accept = document.createElement('button');
        accept.type = 'button';
        accept.className = 'ep-prompt__btn ep-prompt__btn--primary';
        accept.textContent = prompt.accept_label || 'Ativar notificações';

        actions.appendChild(decline);
        actions.appendChild(accept);
        content.appendChild(actions);

        root.appendChild(bell);
        root.appendChild(content);

        decline.addEventListener('click', function () {
            // Seção 19.3: "Agora não" adia por mais tempo que fechar.
            snooze(prompt.redisplay_later_days || 30);
            report('preprompt_dismiss');
            close(root);
        });

        accept.addEventListener('click', function () {
            report('preprompt_accept');
            close(root);
            requestPermission();
        });

        return root;
    }

    /**
     * Tema escolhido em Aparência: light, dark ou auto (padrão). Antes da
     * versão 1.0.5 o valor era salvo mas nunca aplicado — o pré-prompt
     * seguia sempre o sistema do visitante.
     */
    function promptTheme(appearance, prompt) {
        var theme = appearance.theme || prompt.theme || 'auto';

        return theme === 'light' || theme === 'dark' ? theme : 'auto';
    }

    /** Cores e borda da tela Aparência. Só hexadecimal e número passam. */
    function applyAppearance(root, appearance) {
        var hex = /^#[0-9a-f]{6}$/i;

        if (appearance.accent && hex.test(appearance.accent)) {
            root.style.setProperty('--ep-accent', appearance.accent);
        }

        if (appearance.button_color && hex.test(appearance.button_color)) {
            root.style.setProperty('--ep-button', appearance.button_color);
        }

        var radius = parseInt(appearance.radius, 10);

        if (!isNaN(radius)) {
            root.style.setProperty('--ep-radius', Math.max(0, Math.min(40, radius)) + 'px');
        }
    }

    function close(root) {
        root.classList.add('ep-prompt--leaving');
        setTimeout(function () {
            if (root.parentNode) root.parentNode.removeChild(root);
        }, 200);
    }

    function snooze(days) {
        store('snooze_until', Date.now() + days * 24 * 60 * 60 * 1000);
    }

    /**
     * Aviso apontando para o ícone da barra de endereço.
     *
     * Existe para um beco sem saída: quando o navegador entra em modo
     * discreto, ele não abre janela nenhuma — troca o pedido por um ícone
     * pequeno na barra de endereço, que quase ninguém percebe. A promessa
     * volta com "default" e o visitante não viu pergunta alguma.
     *
     * A página não pode forçar a janela, e não pode desenhar fora da sua
     * própria área — então não há como apontar literalmente para o ícone do
     * navegador. O que dá para fazer é o que este aviso faz: encostar no alto
     * da tela, do lado onde o ícone fica, e dizer onde procurar. É o único
     * caminho que resta para quem quer receber e não conseguiu.
     *
     * Aparece uma vez e some no clique. Não tem botão de aceitar de propósito:
     * nenhum clique nosso abre aquele menu — quem precisa ser clicado é o
     * ícone do navegador. Um botão aqui só criaria um beco dentro do beco.
     */
    function mostrarDicaDaBarra() {
        var textos = config.i18n || {};

        return desenharSeta({
            titulo: textos.hintTitle || 'Falta um passo para receber',
            corpo: textos.hintBody
                || 'Seu navegador escondeu o pedido de permissão. Clique no ícone de sino ou de cadeado na barra de endereço e escolha "Permitir" para as notificações.',
            segundos: 15,
        });
    }

    /**
     * Modal de captura: acompanha o pedido nativo que ACABOU de abrir.
     *
     * Mesma peça do aviso acima, outro momento e outro recado — e a diferença
     * entre os dois é toda a razão de existirem:
     *
     *   dica     o navegador ESCONDEU o pedido. O recado manda procurar o
     *            ícone na barra de endereço, porque não ha janela para
     *            confirmar.
     *   captura  o pedido ABRIU agora. O recado aponta para ele e diz o que
     *            clicar, porque a janela do navegador aparece longe de onde a
     *            pessoa estava olhando — no alto, colada ao endereço — e
     *            quem não a percebe simplesmente volta a ler.
     *
     * Não tem botão de aceitar, pela mesma razão do outro: nenhum clique
     * nosso responde ao pedido do navegador. Quem responde é o "Permitir"
     * dele, e o nosso papel é só levar o olho até lá.
     */
    function mostrarCapturaDoNativo() {
        var textos = config.i18n || {};

        return desenharSeta({
            titulo: textos.captureTitle || 'Confirme no navegador',
            corpo: textos.captureBody
                || 'Clique em "Permitir" no aviso do navegador, perto do endereço do site, para receber as notificações.',
            // Mais curto que a dica: ou a pessoa responde ao pedido do
            // navegador agora, ou ele proprio some e o cartao vira enfeite.
            segundos: 12,
        });
    }

    /**
     * Modal Seta: a tela escurece e uma seta grande aponta para o "Permitir".
     *
     * Vai mais longe que o modal de captura, e de propósito. O cartão pequeno
     * convive com a página; este escurece tudo, deixando na tela só a seta e a
     * frase. Serve a quem precisa de conversão alta e aceita o custo: por um
     * instante o visitante não consegue ler o site.
     *
     * Por isso ele sai sozinho de três formas — quando a pessoa responde ao
     * navegador, quando toca em qualquer lugar e quando o tempo acaba. Uma
     * tela escura presa seria pior que não pedir nada.
     *
     * Onde a seta fica muda com o aparelho, porque o botão nasce em lugares
     * opostos: no Android o aviso ocupa a largura toda e o "Permitir" fica à
     * DIREITA; no computador a janela nasce colada ao endereço, à ESQUERDA.
     * Uma seta apontando para o lado errado é pior que seta nenhuma — manda a
     * pessoa procurar onde não tem nada.
     */
    function mostrarSetaGrande() {
        if (document.querySelector('.ep-seta')) return null;

        /*
         * Duas apresentacoes para o mesmo estilo, porque o alvo e diferente.
         *
         * celular  o aviso do Chrome ocupa a largura toda e some rapido. A
         *          tela escurece e uma seta grande aponta para o "Permitir" —
         *          nada mais na tela compete com ela.
         * desktop  o pedido vira um sino pequeno na barra de endereco, que
         *          passa despercebido. Escurecer a pagina inteira por causa de
         *          um icone de 16px seria desproporcional; o que funciona e um
         *          cartao no canto, com uma seta curva mirando o sino.
         */
        var celular = isMobile();

        /*
         * Diz qual variante foi desenhada. "Nao apareceu nada" foi a duvida
         * mais cara desta funcao — e no desktop ela teve uma causa invisivel:
         * o cartao ficava atras da janela do navegador, que e cromo e cobre a
         * pagina. Com esta linha, o console separa "nao desenhou" de
         * "desenhou e algo tapou".
         */
        log('Modal Seta: desenhando a versao de ' + (celular ? 'celular (tela escurecida)' : 'computador (cartao no canto)') + '.');

        return celular ? setaDeCelular() : cartaoDeDesktop();
    }

    /** Celular: tela escurecida com a seta grande apontando para cima. */
    function setaDeCelular() {
        var textos = config.i18n || {};

        var root = document.createElement('div');
        root.className = 'ep-seta ep-seta--celular';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-live', 'polite');

        var seta = document.createElement('span');
        seta.className = 'ep-seta__chevron';
        seta.setAttribute('aria-hidden', 'true');

        /*
         * A frase vem partida em tres para que "Permitir" possa ser destacado
         * sem montar HTML a partir de texto do site: cada pedaco entra como
         * textContent, e o do meio ganha a cor por classe.
         */
        var frase = document.createElement('p');
        frase.className = 'ep-seta__texto';

        var antes = document.createElement('span');
        antes.textContent = textos.arrowBefore || 'Para autorizar, clique em ';

        var destaque = document.createElement('strong');
        destaque.className = 'ep-seta__destaque';
        destaque.textContent = '\u201C' + (textos.arrowButton || 'Permitir') + '\u201D';

        var depois = document.createElement('span');
        depois.textContent = textos.arrowAfter || ' na parte superior da tela';

        frase.appendChild(antes);
        frase.appendChild(destaque);
        frase.appendChild(depois);

        root.appendChild(seta);
        root.appendChild(frase);

        return publicarSeta(root, true);
    }

    /**
     * Desktop: cartao no canto superior esquerdo, com seta curva para o sino.
     *
     * Sem escurecer a pagina. No computador o pedido do navegador nao toma a
     * tela — ele encolhe para um icone na barra de endereco — e apagar o site
     * inteiro para apontar um icone seria trocar um exagero por outro.
     */
    function cartaoDeDesktop() {
        var textos = config.i18n || {};

        var root = document.createElement('div');
        root.className = 'ep-seta ep-seta--desktop';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-live', 'polite');

        var cartao = document.createElement('div');
        cartao.className = 'ep-seta__cartao';

        var topo = document.createElement('div');
        topo.className = 'ep-seta__topo';

        var titulo = document.createElement('p');
        titulo.className = 'ep-seta__titulo';
        titulo.textContent = textos.arrowDeskTitle || 'Vamos manter contato!';

        /*
         * Sino e estrela: as mesmas figuras que o Chrome desenha na barra de
         * endereco quando ha um pedido pendente. Repeti-las aqui e o que liga
         * o cartao ao icone la em cima — a seta sozinha aponta para um lugar,
         * estas dizem o que procurar quando se chega nele.
         */
        var icones = document.createElement('span');
        icones.className = 'ep-seta__icones';
        icones.setAttribute('aria-hidden', 'true');

        var sino = document.createElement('span');
        sino.className = 'ep-seta__sino';

        var estrela = document.createElement('span');
        estrela.className = 'ep-seta__estrela';
        estrela.textContent = '\u2606';

        icones.appendChild(sino);
        icones.appendChild(estrela);

        var fechar = document.createElement('button');
        fechar.type = 'button';
        fechar.className = 'ep-seta__fechar';
        fechar.setAttribute('aria-label', textos.close || 'Fechar');
        fechar.textContent = '\u00D7';

        topo.appendChild(titulo);
        topo.appendChild(icones);
        topo.appendChild(fechar);

        var corpo = document.createElement('p');
        corpo.className = 'ep-seta__corpo';
        corpo.textContent = textos.arrowDeskBody || 'Clique no sino para receber as nossas notificações';

        // Seta curva mirando o sino da barra de endereco, acima do cartao.
        var curva = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        curva.setAttribute('class', 'ep-seta__curva');
        curva.setAttribute('viewBox', '0 0 120 90');
        curva.setAttribute('aria-hidden', 'true');

        var traco = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        traco.setAttribute('d', 'M8 82 C 10 44, 42 14, 96 10');
        traco.setAttribute('class', 'ep-seta__curva-traco');

        var ponta = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        ponta.setAttribute('d', 'M80 2 L100 9 L82 22');
        ponta.setAttribute('class', 'ep-seta__curva-ponta');

        curva.appendChild(traco);
        curva.appendChild(ponta);

        var nota = document.createElement('p');
        nota.className = 'ep-seta__nota';
        nota.textContent = textos.arrowDeskNote
            || 'Ao permitir, você receberá as novidades publicadas neste site. Pode cancelar quando quiser.';

        cartao.appendChild(topo);
        cartao.appendChild(corpo);
        cartao.appendChild(curva);
        cartao.appendChild(nota);
        root.appendChild(cartao);

        fechar.addEventListener('click', function () {
            fecharSeta(root);
        });

        /*
         * Sem fechar no clique da pagina: aqui o site continua legivel e
         * utilizavel por baixo, e qualquer clique para rolar ou ler apagaria o
         * recado antes de a pessoa achar o sino.
         */
        return publicarSeta(root, false);
    }

    /**
     * Coloca o aviso na tela e combina as saidas.
     *
     * @param {boolean} fecharNoClique Na tela escurecida, sim: ninguem pode
     *        ficar preso atras dela. No cartao de desktop, nao.
     */
    function publicarSeta(root, fecharNoClique) {
        document.body.appendChild(root);

        if (fecharNoClique) {
            root.addEventListener('click', function () {
                fecharSeta(root);
            });
        }

        requestAnimationFrame(function () {
            root.classList.add('ep-seta--visivel');
        });

        setTimeout(function () {
            fecharSeta(root);
        }, 15000);

        return root;
    }

    function fecharSeta(root) {
        if (!root || !root.parentNode) return;

        root.classList.remove('ep-seta--visivel');

        setTimeout(function () {
            if (root.parentNode) root.parentNode.removeChild(root);
        }, 220);
    }

    function fecharAviso(root) {
        if (!root) return;

        if (root.classList.contains('ep-seta')) {
            fecharSeta(root);

            return;
        }

        fecharDica(root);
    }

    function fecharSeta(root) {
        if (!root || !root.parentNode) return;

        root.classList.remove('ep-seta--visivel');

        setTimeout(function () {
            if (root.parentNode) root.parentNode.removeChild(root);
        }, 220);
    }

    /**
     * O cartão com a seta apontando para cima, para o aviso do navegador.
     *
     * A seta aponta para fora da página de propósito. Uma página não pode
     * desenhar sobre a barra do navegador — então o mais perto que dá de
     * "apontar para o Permitir" é encostar no alto da tela, do lado onde o
     * aviso nasce, e deixar a seta fazer o resto.
     *
     * @param {{titulo: string, corpo: string, segundos: number}} opcoes
     * @return {?Element} o cartão, ou null se já havia um na tela.
     */
    function desenharSeta(opcoes) {
        if (document.querySelector('.ep-hint')) return null;

        var appearance = appearanceConfig();
        var prompt = promptConfig();
        var textos = config.i18n || {};

        var root = document.createElement('div');
        root.className = 'ep-prompt ep-hint ep-prompt--theme-' + promptTheme(appearance, prompt);
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-live', 'polite');

        applyAppearance(root, appearance);

        var seta = document.createElement('span');
        seta.className = 'ep-hint__arrow';
        seta.setAttribute('aria-hidden', 'true');

        var content = document.createElement('div');
        content.className = 'ep-prompt__content';

        var title = document.createElement('p');
        title.className = 'ep-prompt__title';
        title.textContent = opcoes.titulo;

        var body = document.createElement('p');
        body.className = 'ep-prompt__body';
        body.textContent = opcoes.corpo;

        content.appendChild(title);
        content.appendChild(body);

        var close = document.createElement('button');
        close.type = 'button';
        close.className = 'ep-hint__close';
        close.setAttribute('aria-label', textos.close || 'Fechar');
        close.textContent = '×';
        close.addEventListener('click', function () {
            fecharDica(root);
        });

        root.appendChild(seta);
        root.appendChild(content);
        root.appendChild(close);
        document.body.appendChild(root);

        requestAnimationFrame(function () {
            root.classList.add('ep-prompt--visible');
        });

        // Some sozinho: o recado e curto e a pessoa esta lendo outra coisa.
        setTimeout(function () {
            fecharDica(root);
        }, Math.max(1, opcoes.segundos || 15) * 1000);

        return root;
    }

    function fecharDica(root) {
        if (!root || !root.parentNode) return;

        root.classList.remove('ep-prompt--visible');
        root.classList.add('ep-prompt--leaving');

        setTimeout(function () {
            if (root.parentNode) root.parentNode.removeChild(root);
        }, 220);
    }

    function showPrompt() {
        /*
         * `:not(.ep-hint)` porque o aviso da barra de endereço herda a classe
         * `.ep-prompt` para reaproveitar o tema e a aparência do site. Sem
         * isto, um aviso na tela faria o convite desistir de aparecer — e o
         * aviso some sozinho em 15 segundos, deixando a página sem nenhum dos
         * dois.
         */
        if (document.querySelector('.ep-prompt:not(.ep-hint)')) return;

        var element = buildPrompt();
        document.body.appendChild(element);

        // Força o reflow antes de animar, senão a transicao não acontece.
        requestAnimationFrame(function () {
            element.classList.add('ep-prompt--visible');
        });

        report('preprompt_shown');
    }

    /* ------------------------------------------------------ inscrição ---- */

    /**
     * @param {{dica?: boolean}} [opcoes] `dica: false` suprime o aviso da
     *        barra de endereço — para quem já tem um aviso próprio na tela.
     */
    async function requestPermission(opcoes) {
        var permission;

        try {
            permission = await Notification.requestPermission();
        } catch (e) {
            return;
        }

        /*
         * "Negado" e "ninguém respondeu" são resultados opostos, e tratá-los
         * igual sai caro.
         *
         * denied   o visitante viu a pergunta e disse não. A seção 113 manda
         *          não insistir, e é o que fazemos: um ano.
         *
         * default  NINGUÉM decidiu nada. O Chrome escondeu o pedido ("o Chrome
         *          acredita que você não quer receber notificações deste
         *          site"), ou o navegador descartou a chamada. O visitante não
         *          viu pergunta alguma.
         *
         * Dar um ano de silêncio ao segundo caso descarta, de uma vez, todo
         * visitante de um navegador em modo discreto — gente que nunca foi
         * perguntada. E registrar isso como recusa enche o funil de opt-in do
         * painel com negativas que não existiram, estragando justamente o
         * número que diria se o convite está funcionando.
         *
         * Um dia é o bastante para não repetir o pedido a cada página, e curto
         * o bastante para a pessoa ser perguntada de novo quando o navegador
         * voltar a mostrar — seja porque ela liberou o site na barra de
         * endereço, seja porque a reputação do domínio se recuperou.
         */
        if (permission === 'denied') {
            report('native_permission_denied');
            snooze(365);
            refreshWidget();

            return;
        }

        if (permission !== 'granted') {
            log('o navegador não exibiu o pedido (modo discreto); nenhuma resposta foi dada.');

            // O sino tem o proprio aviso dentro do painel; dois seria demais.
            if (!opcoes || opcoes.dica !== false) {
                mostrarDicaDaBarra();
            }

            snooze(1);
            refreshWidget();

            return;
        }

        report('native_permission_granted');

        await subscribe(true);
    }

    async function subscribe(pedidoExplicito) {
        try {
            var registration = await registerServiceWorker();

            if (!registration) return;

            var serverKey = urlBase64ToUint8Array(config.vapidPublicKey);
            var subscription = await registration.pushManager.getSubscription();

            /*
             * Subscription criada com OUTRA chave VAPID — chave do site
             * rotacionada, ou herdada de um provedor anterior. O Push Service
             * recusaria todos os nossos envios para ela. Descarta e cria de
             * novo com a chave atual, avisando o painel da antiga.
             */
            if (subscription && !sameKey(subscription, serverKey)) {
                log('a inscrição existente foi feita com outra chave VAPID; recriando.');

                var oldEndpoint = subscription.endpoint;
                await subscription.unsubscribe();
                subscription = null;

                notifyUnsubscribe(oldEndpoint);
            }

            if (!subscription) {
                subscription = await registration.pushManager.subscribe({
                    // userVisibleOnly é obrigatório: o navegador exige que toda
                    // mensagem resulte em notificação visível.
                    userVisibleOnly: true,
                    applicationServerKey: serverKey,
                });
            }

            await sendSubscription(subscription, pedidoExplicito === true);
        } catch (e) {
            // Antes este bloco era vazio, e toda falha de inscrição virava um
            // assinante que simplesmente nunca chegava ao painel. Uma linha no
            // console, para quem investiga, não incomoda o visitante.
            log('falha ao inscrever este navegador:', e && e.message ? e.message : e);
            widgetError = 'Não foi possível ativar neste navegador. Recarregue a página e tente de novo.';
        }
    }

    /**
     * navigator.serviceWorker.ready nunca rejeita: se o worker não ativar,
     * a promessa fica pendente para sempre — e o botão do sino ficava em
     * "Ativando..." indefinidamente. Com prazo, vira erro tratavel.
     */
    function readyWithTimeout(ms) {
        return Promise.race([
            navigator.serviceWorker.ready,
            new Promise(function (resolve, reject) {
                setTimeout(function () {
                    reject(new Error('o Service Worker não ativou em ' + (ms / 1000) + ' s'));
                }, ms);
            }),
        ]);
    }

    /** A inscrição existente foi feita com a chave VAPID atual do site? */
    function sameKey(subscription, serverKey) {
        var current = subscription.options && subscription.options.applicationServerKey;

        // Navegador que não expoe a chave: sem como comparar, assume a atual.
        if (!current) return true;

        var bytes = new Uint8Array(current);

        if (bytes.length !== serverKey.length) return false;

        for (var i = 0; i < bytes.length; i++) {
            if (bytes[i] !== serverKey[i]) return false;
        }

        return true;
    }

    function notifyUnsubscribe(endpoint) {
        try {
            fetch(config.endpoints.unsubscribe, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ endpoint: endpoint }),
                keepalive: true,
            });
        } catch (e) { /* o painel descobre sozinho no próximo envio */ }
    }

    /**
     * Seção 17 — compatibilidade com Service Workers existentes.
     *
     * No modo "integration" ou "custom", o site já tem o próprio Service
     * Worker e o plugin NÃO registra o seu: sobrescrever o registro na raiz
     * quebraria o PWA ou o cache offline do site.
     *
     * Em todos os caminhos, a função só devolve um registro com worker ATIVO.
     * O Chrome e o Edge recusam pushManager.subscribe() enquanto o worker
     * recém-registrado ainda está instalando ("no active Service Worker"); o
     * Safari espera. Sem aguardar a ativacao, a primeira visita falhava nos
     * navegadores Chromium e só a página seguinte funcionava.
     */
    async function registerServiceWorker() {
        if (config.integrationMode !== 'exclusive') {
            var siteRegistration = await navigator.serviceWorker.getRegistration('/');

            if (!siteRegistration) {
                // Sem Service Worker do site, não há onde enxertar os listeners.
                log('modo de integração "' + config.integrationMode + '", mas o site não tem Service Worker registrado.');
                widgetError = 'As notificações ainda não estão disponíveis neste site.';

                return null;
            }

            return readyWithTimeout(15000);
        }

        var existing = await navigator.serviceWorker.getRegistration('/');
        var worker = existing && (existing.active || existing.waiting || existing.installing);

        if (worker) {
            var script = worker.scriptURL || '';

            // Outro Service Worker controla a raiz: não substituimos (seção 17).
            // O motivo vai para o console, e a tela de Diagnóstico do plugin
            // mostra o conflito ao operador.
            if (script.indexOf('encontra-push-sw.js') === -1) {
                log('outro Service Worker controla este site e não será substituído: ' + script
                    + ' — veja Encontra Push > Diagnóstico no wp-admin.');
                widgetError = 'Este navegador já recebe notificações deste site por outro serviço.';

                return null;
            }

            return readyWithTimeout(15000);
        }

        await navigator.serviceWorker.register(config.serviceWorker, { scope: '/' });

        return readyWithTimeout(15000);
    }

    async function sendSubscription(subscription, pedidoExplicito) {
        var json = subscription.toJSON();
        var params = new URLSearchParams(window.location.search);

        var response = await fetch(config.endpoints.subscribe, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                endpoint: json.endpoint,
                p256dh: json.keys && json.keys.p256dh,
                auth: json.keys && json.keys.auth,
                client_id: clientId(),
                resubscribe: pedidoExplicito === true,
                expiration_time: subscription.expirationTime || null,
                language: navigator.language,
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                device_type: deviceType(),
                source_url: window.location.href,
                referrer: document.referrer || '',
                utm_source: params.get('utm_source') || '',
                utm_medium: params.get('utm_medium') || '',
                utm_campaign: params.get('utm_campaign') || '',
                utm_content: params.get('utm_content') || '',
            }),
        });

        // Antes a resposta era ignorada: um 403 de firewall ou um erro do
        // painel deixava o navegador inscrito mas ausente da base.
        if (!response.ok) {
            log('o site recusou a inscrição (HTTP ' + response.status + '). Veja Encontra Push > Diagnóstico.');
            widgetError = 'O site não conseguiu registrar a inscrição agora. Tente de novo em instantes.';

            return;
        }

        /*
         * O painel recusou reinscrever: esta pessoa ja tinha pedido para sair,
         * e a saida vale mesmo que o navegador nao soubesse dela.
         *
         * E o caso de quem foi cancelado pelo painel, ou de quem saiu num
         * navegador que depois perdeu o armazenamento. Antes nada disso
         * chegava aqui: a permissao continuava concedida, o plugin reenviava a
         * subscription a cada visita e o painel reativava a linha sem olhar o
         * estado anterior — a pessoa voltava a receber sozinha.
         *
         * Gravar a recusa e o que faz o navegador parar de tentar. Voltar
         * exige gesto explicito no sino, que limpa este estado.
         */
        var corpo = null;

        try {
            corpo = await response.json();
        } catch (e) { /* resposta sem corpo: segue como inscrição normal */ }

        if (corpo && corpo.opted_out) {
            store('unsubscribed', '1');
            store('subscribed', '0');
            log('este navegador havia cancelado; o painel não reinscreveu.');

            refreshWidget();

            return;
        }

        store('subscribed', '1');
        store('unsubscribed', '0');
        log('inscrição registrada no painel.');

        refreshWidget();
    }

    /* ------------------------------------------------------------ iOS ---- */

    /**
     * Seção 20 — iPhone e iPad.
     *
     * No iOS/iPadOS, Web Push só funciona com o site instalado na Tela de
     * Início é aberto pelo ícone. Em Safari comum, PushManager sequer existe.
     *
     * A instrução só aparece quando o ambiente realmente exige o passo extra:
     * se já estiver em modo standalone com suporte, não dizemos nada.
     */
    function maybeShowIosGuide() {
        var isAppleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

        if (!isAppleMobile) return;

        var standalone = window.navigator.standalone === true ||
            window.matchMedia('(display-mode: standalone)').matches;

        // Já instalado e ainda sem suporte: não há instrução que resolva.
        if (standalone) return;

        if (read('ios_guide_seen')) return;

        var prompt = promptConfig();

        if (prompt.mode === 'disabled') return;

        var root = document.createElement('div');
        root.className = 'ep-prompt ep-prompt--bottom-center ep-prompt--ios ep-prompt--theme-'
            + promptTheme(appearanceConfig(), prompt);
        applyAppearance(root, appearanceConfig());
        root.setAttribute('role', 'dialog');

        var content = document.createElement('div');
        content.className = 'ep-prompt__content';

        var title = document.createElement('p');
        title.className = 'ep-prompt__title';
        title.textContent = config.i18n.iosTitle;
        content.appendChild(title);

        var list = document.createElement('ol');
        list.className = 'ep-prompt__steps';

        config.i18n.iosSteps.forEach(function (step) {
            var item = document.createElement('li');
            item.textContent = step;
            list.appendChild(item);
        });

        content.appendChild(list);

        var actions = document.createElement('div');
        actions.className = 'ep-prompt__actions';

        var close_button = document.createElement('button');
        close_button.type = 'button';
        close_button.className = 'ep-prompt__btn ep-prompt__btn--ghost';
        close_button.textContent = config.i18n.close;

        close_button.addEventListener('click', function () {
            store('ios_guide_seen', '1');
            close(root);
        });

        actions.appendChild(close_button);
        content.appendChild(actions);
        root.appendChild(content);

        document.body.appendChild(root);
        requestAnimationFrame(function () {
            root.classList.add('ep-prompt--visible');
        });
    }

    /* ---------------------------------------------------------- disparo -- */

    function boot() {
        var counters = trackVisit();

        initWidget();

        // Já concedida: garante que a subscription atual chegou ao painel
        // (o navegador pode ter trocado o endpoint) — sem pedir nada de novo.
        // Exceto se o visitante escolheu "Parar de receber": a permissão do
        // navegador continua concedida, mas a vontade dele é não receber.
        if (Notification.permission === 'granted') {
            if (read('unsubscribed') !== '1') {
                subscribe();
            }

            return;
        }

        if (!shouldShowPrompt()) return;

        var prompt = promptConfig();

        switch (prompt.mode) {
            case 'scroll':
                bindScroll(prompt.scroll_percent || 20);
                break;

            case 'visits':
                if (counters.visits >= (prompt.visits || 2)) {
                    ask();
                } else {
                    // Sem isto, o visitante na primeira de duas visitas ve o
                    // mesmo nada de quem esta bloqueado — e sao coisas opostas.
                    log('gatilho por visitas: esta e a ' + counters.visits + '.ª de '
                        + (prompt.visits || 2) + ' necessarias.');
                }
                break;

            case 'pageviews':
                if (counters.pageviews >= (prompt.pageviews || 2)) {
                    ask();
                } else {
                    log('gatilho por paginas: esta e a ' + counters.pageviews + '.ª de '
                        + (prompt.pageviews || 2) + ' necessarias nesta sessao.');
                }
                break;

            // Seletor e manual dependem de um clique, e clique já e a ação do
            // usuário que autoriza o pedido nativo: os dois modos vão direto
            // ao navegador, independentemente do estilo escolhido.
            case 'selector':
                bindSelector(prompt.css_selector);
                break;

            case 'manual':
                bindSelector('[data-encontra-push-subscribe]');
                break;

            default:
                setTimeout(ask, (prompt.delay_seconds || 8) * 1000);
        }

        /*
         * Diz o que ficou armado, e com que estilo.
         *
         * E a linha que responde "o que ele esta esperando?" — pergunta que
         * antes exigia abrir o codigo. No estilo direto ela avisa que o
         * proximo passo depende de um gesto do visitante: sem esse aviso,
         * esperar por um clique e nao ter nada acontecendo na tela sao
         * indistinguiveis de fora.
         */
        /*
         * O rotulo sai de um mapa, e nao de um ternario.
         *
         * O ternario so conhecia `native` e "o resto" — escrito quando so
         * existiam dois estilos. Com `capture` e `arrow` ele passou a anunciar
         * "pre-prompt do site" para os dois, enquanto a linha seguinte dizia
         * "estilo direto". Duas linhas do mesmo console se contradizendo e
         * pior que log nenhum: manda investigar o lugar errado.
         */
        var rotulos = {
            custom: 'pre-prompt do site',
            native: 'direto do navegador',
            capture: 'direto com modal de captura',
            arrow: 'Modal Seta'
        };

        log('gatilho armado: ' + (prompt.mode || 'delay')
            + ', estilo ' + (rotulos[prompt.style] || rotulos.custom) + '.');
    }

    /*
     * Ponto único de "chegou a hora de pedir".
     *
     * `style` decide COMO pedir; o modo (segundos, visitas, páginas) decide
     * QUANDO. São coisas separadas de propósito: dá para pedir direto o nativo
     * depois de 3 páginas, ou mostrar o pré-prompt na hora.
     */
    function ask() {
        /*
         * A chamada nativa NUNCA sai daqui direto.
         *
         * Todo caminho que chega ao ask() é um gatilho sem clique: segundos,
         * rolagem, visitas e páginas. E pedir permissão sem gesto do usuário
         * não é apenas ineficaz, é contraproducente:
         *
         *   Chrome  bloqueia sozinho e avisa o visitante que "o site tentou
         *           mostrar notificações sem nenhuma interação". A promessa
         *           volta com "default", como se ninguém tivesse decidido.
         *   Firefox ignora a chamada em silêncio.
         *   Safari  recusa.
         *
         * Repetir isso a cada visita é o padrão que faz o Chrome rebaixar o
         * domínio inteiro para o pedido silencioso, e essa decisão não tem
         * volta fácil.
         *
         * Os dois estilos resolvem o mesmo problema — de onde vem o clique —
         * por caminhos diferentes:
         *
         *   custom   o clique é no botão do nosso pré-prompt;
         *   native   o clique é o próximo que o visitante der na página;
         *   capture  idem, e um cartão aponta para o aviso do navegador;
         *   arrow    idem, e a tela escurece com uma seta grande apontando
         *            para o botão "Permitir" do navegador.
         */
        var style = promptConfig().style;

        if (style === 'native' || style === 'capture' || style === 'arrow') {
            aguardarGesto(style);

            return;
        }

        showPrompt();
    }

    /**
     * Estilo "direto o pedido do navegador" em gatilho sem clique.
     *
     * Em vez de desistir, espera o visitante encostar na página — e dispara o
     * pedido nativo DENTRO desse evento, que é o que dá ao navegador o gesto
     * exigido. Nenhum convite do site aparece: é exatamente o que "direto"
     * promete.
     *
     * O custo, que a tela de configuração declara: quem lê a página inteira
     * sem clicar em nada nunca é perguntado. Troca-se alcance por conversão de
     * quem interage — e por isso o padrão continua sendo o pré-prompt.
     */
    /**
     * @param {string} [estilo] `capture` mostra o cartão pequeno junto do
     *        pedido; `arrow` escurece a tela com a seta grande; qualquer outro
     *        valor abre só o pedido do navegador.
     */
    function aguardarGesto(estilo) {
        /*
         * Nem todo evento de entrada serve: o navegador só considera "gesto do
         * usuário" uma lista fechada, e ela trata mouse e toque de formas
         * DIFERENTES.
         *
         *   mouse  `pointerdown` já concede a ativação. Melhor que `click`
         *          porque chega quando o botão desce, antes de um clique em
         *          link começar a navegar — com `click`, metade dos gestos de
         *          uma página seria um link e o pedido abriria com a página já
         *          saindo, levando a janela junto.
         *
         *   toque  `pointerdown` NÃO concede. Quem concede é `pointerup` ou
         *          `touchend`. Escutar só o primeiro faria o pedido sair sem
         *          ativação no celular — o Android o descartaria em silêncio, e
         *          o disparo único já teria sido gasto. No celular não há ícone
         *          na barra de endereço para recuperar, então o visitante
         *          ficaria sem nenhuma chance.
         *
         *   teclado `keydown`.
         *
         * `touchend` fica como rede para navegador antigo sem Pointer Events.
         *
         * Captura ligada para que um `stopPropagation()` do tema não nos deixe
         * surdos; passivo porque não cancelamos nada.
         */
        var eventos = ['pointerdown', 'pointerup', 'touchend', 'keydown'];
        var disparado = false;

        function soltar() {
            eventos.forEach(function (nome) {
                document.removeEventListener(nome, aoGesto, { capture: true });
            });
        }

        function aoGesto(event) {
            if (disparado) return;

            /*
             * O toque desce em `pointerdown` mas só vira gesto no `pointerup`.
             * Deixar passar aqui queimaria a única chance com uma chamada que
             * o navegador vai ignorar.
             */
            if (event && event.type === 'pointerdown' && event.pointerType && event.pointerType !== 'mouse') {
                return;
            }

            disparado = true;
            soltar();

            log('gesto do visitante recebido (' + (event && event.type) + '); abrindo o pedido do navegador.');

            /*
             * O cartão vai ANTES do pedido, e isso importa duas vezes.
             *
             * Desenhar um elemento não gasta a ativação do gesto — quem
             * gastaria seria esperar por uma promessa antes de pedir. E o
             * cartão precisa já estar na tela quando a janela do navegador
             * abrir: aparecer depois dela seria chegar atrasado na única
             * fração de segundo em que o visitante decide se olha ou ignora.
             */
            var cartao = null;

            if (estilo === 'capture') {
                cartao = mostrarCapturaDoNativo();
            } else if (estilo === 'arrow') {
                cartao = mostrarSetaGrande();
            }

            /*
             * A dica de "pedido escondido" so faz sentido quando nao ha nada
             * nosso na tela. Com cartao ou com a seta, ela seria um segundo
             * recado dizendo outra coisa ao mesmo tempo.
             */
            var pedido = requestPermission({ dica: cartao === null });

            /*
             * Respondeu ao navegador: o cartão perdeu a função. Deixá-lo até
             * o tempo acabar o transformaria num aviso pedindo um clique que
             * a pessoa acabou de dar.
             */
            if (cartao && pedido && typeof pedido.then === 'function') {
                pedido.then(function () {
                    fecharAviso(cartao);
                });
            }
        }

        eventos.forEach(function (nome) {
            document.addEventListener(nome, aoGesto, { capture: true, passive: true });
        });

        log('estilo direto: aguardando o próximo gesto do visitante para abrir o pedido do navegador.');
    }

    /**
     * Dispara quando o visitante rolou a fração pedida da página.
     *
     * A conta e sobre o que HA para rolar (`scrollHeight - innerHeight`), e
     * não sobre a altura do documento: numa matéria de 6.000px numa janela de
     * 900px, rolar 20% significa descer 1.020px, e não 1.200px. Medir a cada
     * evento, em vez de uma vez só, importa porque imagem que chega depois,
     * bloco de comentários e anúncio esticam o documento enquanto a pessoa lê.
     */
    function bindScroll(percent) {
        var alvo = Math.min(100, Math.max(1, parseInt(percent, 10) || 20));
        var disparado = false;

        function fracao() {
            var rolavel = document.documentElement.scrollHeight - window.innerHeight;

            // Documento menor que a janela: não ha rolagem, e a fração não
            // existe. Devolver 0 faria o gatilho esperar para sempre.
            if (rolavel <= 0) return null;

            var rolado = window.scrollY || document.documentElement.scrollTop || 0;

            return (rolado / rolavel) * 100;
        }

        function disparar() {
            if (disparado) return;

            disparado = true;
            window.removeEventListener('scroll', aoRolar);
            window.removeEventListener('resize', aoRolar);
            ask();
        }

        function aoRolar() {
            var atual = fracao();

            if (atual !== null && atual >= alvo) disparar();
        }

        window.addEventListener('scroll', aoRolar, { passive: true });
        window.addEventListener('resize', aoRolar, { passive: true });

        // Ao voltar pelo histórico o navegador restaura a posição: a pessoa
        // pode já estar além do limite sem gerar nenhum evento de rolagem.
        aoRolar();

        /*
         * Página curta demais para rolar nunca geraria o evento, e o convite
         * nunca apareceria — o gatilho viraria um "desativado" silencioso.
         * Nesse caso ele sai assim que a página termina de carregar.
         *
         * A checagem espera o load de propósito: antes dele a imagem que ainda
         * falta esticaria o documento, e uma matéria longa seria confundida
         * com uma página curta.
         */
        function conferirPaginaCurta() {
            if (fracao() === null) disparar();
        }

        if (document.readyState === 'complete') {
            conferirPaginaCurta();
        } else {
            window.addEventListener('load', conferirPaginaCurta);
        }
    }

    function bindSelector(selector) {
        if (!selector) return;

        document.addEventListener('click', function (event) {
            var trigger = event.target.closest(selector);

            if (!trigger) return;

            event.preventDefault();

            // Clique explícito já é a ação do usuário que a seção 19.1 exige:
            // pode ir direto para o prompt nativo.
            report('preprompt_accept');
            requestPermission();
        });
    }

    /* ------------------------------------------------ sino de notícias -- */

    /*
     * Botão fixo com sino na lateral do site (Encontra Push > Sino de notícias).
     *
     *   inscrito      -> últimas notícias, com contador de não lidas e o botão
     *                    "Parar de receber";
     *   não inscrito  -> convite com o botão de ativar;
     *   bloqueado     -> como liberar no navegador;
     *   sem suporte   -> no iPhone, os passos da Tela de Início.
     *
     * Tudo montado com textContent: nenhum texto vindo do site vira HTML.
     */

    var widget = null; // { root, button, badge, panel, body, foot, open }

    // Último motivo de falha da inscrição, mostrado no convite do sino.
    var widgetError = '';

    function onReady(callback) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', callback);
        } else {
            callback();
        }
    }

    function el(tag, className, text) {
        var node = document.createElement(tag);

        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;

        return node;
    }

    function widgetConfig() {
        return config.widget || null;
    }

    function widgetItems() {
        var cfg = widgetConfig();

        return (cfg && Array.isArray(cfg.items)) ? cfg.items : [];
    }

    function readIds() {
        return (read('widget_read') || '').split(',').filter(Boolean);
    }

    function isUnread(item) {
        var seen = parseInt(read('widget_seen') || '0', 10);
        var published = Date.parse(item.date);

        if (readIds().indexOf(String(item.id)) !== -1) return false;

        return isNaN(published) || published > seen;
    }

    function unreadCount() {
        return widgetItems().filter(isUnread).length;
    }

    function markRead(id) {
        var ids = readIds();

        if (ids.indexOf(String(id)) === -1) {
            ids.unshift(String(id));
        }

        store('widget_read', ids.slice(0, 50).join(','));
    }

    function markAllRead() {
        store('widget_seen', Date.now());
        store('widget_read', '');
    }

    function timeAgo(iso) {
        var time = Date.parse(iso);

        if (isNaN(time)) return '';

        var seconds = Math.round((time - Date.now()) / 1000);
        var units = [
            ['year', 31536000], ['month', 2592000], ['week', 604800],
            ['day', 86400], ['hour', 3600], ['minute', 60],
        ];

        try {
            var rtf = new Intl.RelativeTimeFormat('pt-BR', { numeric: 'auto' });

            for (var i = 0; i < units.length; i++) {
                if (Math.abs(seconds) >= units[i][1]) {
                    return rtf.format(Math.round(seconds / units[i][1]), units[i][0]);
                }
            }

            return rtf.format(0, 'minute');
        } catch (e) {
            return new Date(time).toLocaleDateString('pt-BR');
        }
    }

    function isAppleMobile() {
        return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    }

    /** Estado atual do visitante, conferido no próprio navegador. */
    async function widgetState() {
        if (!supported) return 'unsupported';
        if (Notification.permission === 'denied') return 'blocked';
        if (Notification.permission !== 'granted') return 'default';

        try {
            var registration = await navigator.serviceWorker.getRegistration('/');
            var subscription = registration && await registration.pushManager.getSubscription();

            return subscription && read('unsubscribed') !== '1' ? 'subscribed' : 'default';
        } catch (e) {
            return 'default';
        }
    }

    function bellIcon() {
        var ns = 'http://www.w3.org/2000/svg';
        var svg = document.createElementNS(ns, 'svg');

        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '26');
        svg.setAttribute('height', '26');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');

        ['M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9', 'M13.73 21a2 2 0 0 1-3.46 0'].forEach(function (d) {
            var path = document.createElementNS(ns, 'path');
            path.setAttribute('d', d);
            svg.appendChild(path);
        });

        return svg;
    }

    function initWidget() {
        var cfg = widgetConfig();

        if (!cfg || !cfg.enabled || widget) return;
        if (isMobile() ? !cfg.mobile : !cfg.desktop) return;

        var appearance = appearanceConfig();
        var side = cfg.position === 'left' ? 'left' : 'right';

        var root = el('div', 'ep-bell ep-bell--' + side + ' ep-prompt--theme-' + promptTheme(appearance, promptConfig()));
        applyAppearance(root, appearance);
        root.style.setProperty('--ep-bell-offset', Math.max(0, Math.min(200, parseInt(cfg.offset, 10) || 20)) + 'px');

        var button = el('button', 'ep-bell__button');
        button.type = 'button';
        button.setAttribute('aria-label', cfg.title || 'Notícias');
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-controls', 'ep-bell-panel');
        button.appendChild(bellIcon());

        var badge = el('span', 'ep-bell__badge');
        badge.setAttribute('aria-hidden', 'true');
        button.appendChild(badge);

        var panel = el('div', 'ep-bell__panel');
        panel.id = 'ep-bell-panel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', cfg.title || 'Notícias');
        panel.hidden = true;

        var head = el('div', 'ep-bell__head');
        var headTitle = el('p', 'ep-bell__title');
        var closeButton = el('button', 'ep-bell__close', '×');
        closeButton.type = 'button';
        closeButton.setAttribute('aria-label', 'Fechar');
        head.appendChild(headTitle);
        head.appendChild(closeButton);

        var body = el('div', 'ep-bell__body');
        var foot = el('div', 'ep-bell__foot');

        panel.appendChild(head);
        panel.appendChild(body);
        panel.appendChild(foot);

        root.appendChild(panel);
        root.appendChild(button);
        document.body.appendChild(root);

        widget = { root: root, button: button, badge: badge, panel: panel, title: headTitle, body: body, foot: foot, open: false };

        button.addEventListener('click', function () {
            toggleWidget(!widget.open);
        });

        closeButton.addEventListener('click', function () {
            toggleWidget(false);
            button.focus();
        });

        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && widget.open) {
                toggleWidget(false);
                button.focus();
            }
        });

        document.addEventListener('click', function (event) {
            if (widget.open && !root.contains(event.target)) {
                toggleWidget(false);
            }
        });

        updateBadge();
        maybeShowTeaser();
    }

    /**
     * Card da última notícia ao lado do sino, assim que a página carrega.
     *
     * E a amostra que chama a atenção para o sino: some sozinho depois de
     * alguns segundos e aparece UMA vez por sessão do navegador, para não
     * incomodar quem está navegando pelo site.
     */
    function maybeShowTeaser() {
        var cfg = widgetConfig();

        if (!cfg.teaser || sessionStorageGet('teaser_shown')) return;

        var items = widgetItems().filter(function (item) {
            return /^https?:\/\//i.test(item.url || '');
        });

        if (items.length === 0) return;

        var item = items[0];

        sessionStorageSet('teaser_shown', '1');

        var card = el('div', 'ep-bell__teaser');

        var link = el('a', 'ep-bell__teaser-link');
        link.href = item.url;

        if (item.image && /^https?:\/\//i.test(item.image)) {
            var img = el('img', 'ep-bell__teaser-thumb');
            img.src = item.image;
            img.alt = '';
            img.loading = 'lazy';
            img.width = 56;
            img.height = 56;
            link.appendChild(img);
        }

        var text = el('span', 'ep-bell__teaser-text');
        text.appendChild(el('span', 'ep-bell__teaser-title', item.title));
        text.appendChild(el('span', 'ep-bell__item-time', timeAgo(item.date)));
        link.appendChild(text);

        var close = el('button', 'ep-bell__teaser-close', '×');
        close.type = 'button';
        close.setAttribute('aria-label', 'Fechar');

        card.appendChild(link);
        card.appendChild(close);
        widget.root.appendChild(card);

        requestAnimationFrame(function () {
            card.classList.add('ep-bell__teaser--visible');
        });

        var timer = setTimeout(hide, Math.max(3, Math.min(30, parseInt(cfg.teaser_seconds, 10) || 8)) * 1000);

        function hide() {
            clearTimeout(timer);
            card.classList.remove('ep-bell__teaser--visible');
            setTimeout(function () {
                if (card.parentNode) card.parentNode.removeChild(card);
            }, 220);
        }

        close.addEventListener('click', function (event) {
            event.preventDefault();
            hide();
        });

        // Não some enquanto a pessoa está lendo ou com o dedo em cima.
        card.addEventListener('mouseenter', function () {
            clearTimeout(timer);
        });

        link.addEventListener('click', function () {
            markRead(item.id);
            updateBadge();
        });
    }

    function toggleWidget(open) {
        if (!widget) return;

        widget.open = open;
        widget.panel.hidden = !open;
        widget.button.setAttribute('aria-expanded', open ? 'true' : 'false');
        widget.root.classList.toggle('ep-bell--open', open);

        if (open) {
            renderWidget();
        }
    }

    function updateBadge() {
        if (!widget) return;

        var cfg = widgetConfig();
        var count = unreadCount();

        widget.badge.textContent = count > 9 ? '9+' : String(count);
        widget.badge.hidden = !cfg.badge || count === 0;

        widget.button.setAttribute(
            'aria-label',
            (cfg.title || 'Notícias') + (count > 0 ? ' (' + count + ' não lidas)' : '')
        );
    }

    /** Redesenha o painel se estiver aberto; o contador sempre. */
    function refreshWidget() {
        updateBadge();

        if (widget && widget.open) {
            renderWidget();
        }
    }

    async function renderWidget() {
        var cfg = widgetConfig();
        var state = await widgetState();

        widget.body.textContent = '';
        widget.foot.textContent = '';
        widget.root.setAttribute('data-state', state);

        if (state === 'subscribed') {
            widget.title.textContent = cfg.title;
            renderNews(cfg);

            return;
        }

        /*
         * "Amostra grátis": quem ainda não ativou também vê as notícias, e o
         * convite fica logo abaixo. Ver o que anda sendo publicado convence
         * mais do que qualquer texto pedindo permissão.
         */
        var preview = cfg.preview && widgetItems().length > 0;

        widget.title.textContent = preview ? cfg.title : cfg.subscribe_title;

        if (preview) {
            renderList();
        }

        if (state === 'blocked') {
            widget.foot.appendChild(el('p', 'ep-bell__text ep-bell__text--hint', cfg.blocked_text));
        } else if (state === 'unsupported') {
            renderUnsupported(preview);
        } else {
            renderInvite(cfg, preview);
        }
    }

    function renderNews(cfg) {
        renderList();

        if (unreadCount() > 0) {
            var markAll = el('button', 'ep-bell__link', 'Marcar tudo como lido');
            markAll.type = 'button';
            markAll.addEventListener('click', function () {
                markAllRead();
                refreshWidget();
            });
            widget.foot.appendChild(markAll);
        }

        widget.foot.appendChild(el('p', 'ep-bell__status', cfg.subscribed_text));

        var stop = el('button', 'ep-bell__btn ep-bell__btn--ghost', 'Parar de receber');
        stop.type = 'button';
        stop.addEventListener('click', async function () {
            stop.disabled = true;
            await window.EncontraPushUnsubscribe();
            refreshWidget();
        });
        widget.foot.appendChild(stop);
    }

    /** Lista de notícias, usada tanto para inscritos quanto na amostra. */
    function renderList() {
        var items = widgetItems();

        if (items.length === 0) {
            widget.body.appendChild(el('p', 'ep-bell__text', 'Nenhuma notícia por enquanto.'));

            return;
        }

        var list = el('ul', 'ep-bell__list');

        items.forEach(function (item) {
            if (!/^https?:\/\//i.test(item.url || '')) return;

            var li = el('li', 'ep-bell__entry');
            var link = el('a', 'ep-bell__item' + (isUnread(item) ? ' ep-bell__item--unread' : ''));
            link.href = item.url;

            if (item.image && /^https?:\/\//i.test(item.image)) {
                var img = el('img', 'ep-bell__thumb');
                img.src = item.image;
                img.alt = '';
                img.loading = 'lazy';
                img.width = 56;
                img.height = 56;
                link.appendChild(img);
            }

            var text = el('span', 'ep-bell__item-text');
            text.appendChild(el('span', 'ep-bell__item-title', item.title));
            text.appendChild(el('span', 'ep-bell__item-time', timeAgo(item.date)));
            link.appendChild(text);

            link.addEventListener('click', function () {
                markRead(item.id);
                updateBadge();
            });

            li.appendChild(link);
            list.appendChild(li);
        });

        widget.body.appendChild(list);
    }

    /**
     * Convite para ativar. Com a amostra ligada, ele vem DEPOIS da lista, no
     * rodapé do painel; sem ela, ocupa o painel inteiro.
     */
    function renderInvite(cfg, preview) {
        var target = preview ? widget.foot : widget.body;

        target.appendChild(el('p', preview ? 'ep-bell__status' : 'ep-bell__text', cfg.subscribe_text));

        if (widgetError) {
            widget.body.appendChild(el('p', 'ep-bell__text ep-bell__text--error', widgetError));
        }

        var hint = el('p', 'ep-bell__text ep-bell__text--hint');
        hint.hidden = true;
        widget.body.appendChild(hint);

        var activate = el('button', 'ep-bell__btn ep-bell__btn--primary', cfg.button_label);
        activate.type = 'button';
        activate.addEventListener('click', async function () {
            activate.disabled = true;
            activate.textContent = 'Ativando…';
            widgetError = '';

            report('preprompt_accept');
            store('unsubscribed', '0');

            /*
             * Chrome e Edge às vezes não abrem a janela de permissão: mostram
             * só um ícone de sino na barra de endereço ("pedido silencioso"),
             * e a promessa do navegador fica esperando até a pessoa clicar lá.
             * Sem este aviso, o botão parecia travado em "Ativando...".
             */
            var quietTimer = setTimeout(function () {
                if (Notification.permission === 'default') {
                    hint.textContent = 'Confirme o pedido do navegador. Se nenhuma janela abriu, clique no ícone de sino ou de cadeado na barra de endereço e escolha "Permitir".';
                    hint.hidden = false;
                }
            }, 4000);

            try {
                // Permissão já concedida (ex.: parou de receber antes): só inscreve.
                if (Notification.permission === 'granted') {
                    await subscribe(true);
                } else {
                    // Sem a dica da barra: o painel do sino ja mostra o proprio
                    // aviso logo acima, e dois recados iguais confundem.
                    await requestPermission({ dica: false });
                }
            } finally {
                clearTimeout(quietTimer);
            }

            refreshWidget();
        });

        widget.foot.appendChild(activate);
    }

    function renderUnsupported(preview) {
        var target = preview ? widget.foot : widget.body;

        if (!isAppleMobile()) {
            target.appendChild(el('p', 'ep-bell__text', 'Este navegador não permite notificações neste site.'));
            return;
        }

        target.appendChild(el('p', 'ep-bell__text', config.i18n.iosTitle + ':'));

        var steps = el('ol', 'ep-bell__steps');

        config.i18n.iosSteps.forEach(function (step) {
            steps.appendChild(el('li', null, step));
        });

        target.appendChild(steps);
    }

    /** API publica para o site desinscrever o visitante (seção 22.1). */
    window.EncontraPushUnsubscribe = async function () {
        try {
            var registration = await navigator.serviceWorker.getRegistration('/');

            if (!registration) return false;

            var subscription = await registration.pushManager.getSubscription();

            if (!subscription) return false;

            var endpoint = subscription.endpoint;

            await subscription.unsubscribe();

            // Lembra a escolha: sem isto, a próxima página reinscreveria o
            // navegador sozinha (a permissão continua "granted").
            store('unsubscribed', '1');
            store('subscribed', '0');

            await fetch(config.endpoints.unsubscribe, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ endpoint: endpoint }),
            });

            return true;
        } catch (e) {
            return false;
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
