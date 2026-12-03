# API local de análise de vídeo · v1

O protótipo usa Route Handlers do Next.js e vem desativado. Para testar, instale Node.js 24, FFmpeg com o filtro `drawtext` e `ffprobe`, Tesseract com o modelo `eng` e a fonte DejaVu Sans. Execute em `frontend/`:

```sh
npm ci
npm test
APEX_VIDEO_API_ENABLED=1 npm run dev -- --hostname 127.0.0.1
```

Os testes sobem um servidor próprio. Use `APEX_TEST_FONT` para definir outro caminho para o arquivo DejaVuSans.ttf. Encerre outro `next dev` deste checkout antes de executar a suíte.

## Enviar e consultar um trabalho

```sh
api=http://127.0.0.1:3000/api/v1/video-analyses

# Fixture sintética, escolhida explicitamente e sem corpo.
curl -i -X POST "$api?mode=fixture"

# Upload binário em MP4. Não usa multipart, URL remota ou base64.
curl -i -H 'Content-Type: video/mp4' --data-binary @volta.mp4 "$api"

# Use o caminho retornado no cabeçalho Location.
curl -i "http://127.0.0.1:3000<Location>"
```

O `POST` retorna HTTP `202` com `Location` e um objeto com `apiVersion: "v1"`, `id` (UUID), `mode` (`video` ou `fixture`), `status: "queued"` e `result: null`. O `GET /api/v1/video-analyses/{id}` retorna o mesmo objeto com o estado atual. As respostas usam `Cache-Control: no-store`.

| Status | Significado |
| --- | --- |
| `queued` | Aceito e aguardando processamento. |
| `processing` | Em processamento no servidor. |
| `completed` | Fixture processada ou velocidade e marcha aceitas em todos os quadros amostrados. |
| `limited` | Upload aceito, mas a decodificação ou o OCR ficou incompleto, ou o HUD estava ilegível. |
| `failed` | Processamento falhou. `result` é nulo e `error` descreve a falha. |

O objeto `result` tem `car` e `track` (strings ou nulos), `source`, `simulated`, `evidence`, `recommendations` e `limitations`. Na fixture, `source: "synthetic_hud"` e `simulated: true` identificam todas as evidências como sintéticas. Cada observação inclui tipo, intervalo em segundos, descrição e valor (variação em km/h ou diferença de marcha). No upload, `source: "uploaded_video"` e `simulated: false` identificam um resultado derivado dos bytes enviados. A evidência `container_header` contém formato e tamanho; observações de velocidade e marcha derivam dos valores aceitos pelo OCR. Use também `status` ao apresentar o resultado. Carro e pista ficam nulos nos dois modos. Recomendações e limitações são listas de texto. O resultado não estima uso dos pedais, trajetória ou perda de tempo.

Para uploads, `result.readings` contém uma entrada por quadro lido. `timeSeconds` vem do timestamp de apresentação do quadro na linha do tempo do vídeo. Cada objeto `speed` e `gear` tem `value`, `confidence` de 0 a 100 e `source: "acc_hud_tesseract"`. A confiança é a pontuação do OCR, não uma probabilidade calibrada de acerto. Um recorte abaixo do limiar, vazio ou fora da faixa retorna `value: null`. Quando não há candidato, a confiança também é nula. O HUD deve estar configurado em km/h, pois a unidade não é detectada.

O servidor espera a posição padrão do HUD do ACC em vídeo 16:9 sem rotação, de 640×360 a 3840×2160. O FFmpeg busca quadros nos primeiros oito segundos, com pelo menos um segundo entre quadros. O probe tem limite de quatro segundos, a decodificação de dez e o OCR de dois por recorte.

Erros dos métodos documentados retornam `{ "apiVersion": "v1", "error": { "code": "...", "message": "..." } }`.

| HTTP | Códigos |
| --- | --- |
| 400 | `empty_upload`, `invalid_mode`, `unexpected_body`, `upload_read_failed` |
| 404 | `job_not_found` (desconhecido ou expirado), `api_disabled` |
| 408 | `upload_timeout` |
| 413 | `upload_too_large` |
| 415 | `unsupported_media_type` |
| 422 | `invalid_video` (cabeçalho incompatível ou truncado) |
| 429 | `job_capacity_reached`, `video_worker_busy` |
| 500 | `video_staging_failed` |

| Variável | Padrão | Valores aceitos |
| --- | --- | --- |
| `APEX_VIDEO_API_ENABLED` | Desativada | `1` ativa as rotas locais |
| `APEX_VIDEO_UPLOAD_TIMEOUT_MS` | 30.000 ms | Inteiro de 1 a 600.000 |
| `APEX_VIDEO_MAX_BYTES` | 20 MiB | Inteiro de 1 até 500 MiB em bytes |
| `APEX_VIDEO_MAX_JOBS` | 100 | Inteiro de 1 a 10.000 |
| `APEX_VIDEO_JOB_TTL_SECONDS` | 900 | Inteiro de 1 a 86.400 |
| `APEX_VIDEO_MAX_FRAMES` | 3 | Inteiro de 1 a 5 |
| `APEX_VIDEO_MIN_CONFIDENCE` | 75 | Inteiro de 1 a 100 |

Valores numéricos inválidos usam o padrão. O limite de bytes é aplicado durante a leitura, mesmo sem `Content-Length`. O prazo de upload é total, mesmo quando ainda chegam bytes. Se vencer, o arquivo parcial é removido e o worker é liberado. O worker local aceita um vídeo por vez. O MP4, os quadros e os recortes ficam em um diretório temporário privado, removido ao finalizar ou rejeitar o trabalho normalmente. Uma interrupção abrupta pode deixar arquivos temporários. FFmpeg e ffprobe recebem apenas o caminho local preparado pelo servidor, com referências externas do contêiner desativadas. Uma integração remota também precisa isolar o worker que decodifica arquivos não confiáveis e prever limpeza após interrupções abruptas. Os trabalhos ficam na memória de um único processo e expiram a partir da criação ou desaparecem no reinício.

## Reuso e integração futura

- `drivingAnalyzer.ts` recebe leituras tipadas e roda em Node.js sem carregar o leitor de HUD. A API o usa com leituras do MP4 e com a fixture do contrato.
- `videoAnalyzer.ts` tem funções puras de intervalo e formatação, mas a leitura de metadados usa vídeo HTML. Sua validação de arquivo local atende ao navegador e tem uma política de formatos e tamanho diferente da API.
- `frameExtractor.ts` usa vídeo HTML e Canvas. No servidor, o FFmpeg decodifica os quadros e o recorte reaproveita as regiões e a geometria de `hudDetector.ts`. O navegador e o servidor compartilham a validação numérica em `hud-value.ts`. `hudReader.ts` prepara imagens com Canvas e cria um worker do Tesseract. A compatibilidade do pacote OCR com Node, por si só, não torna esse fluxo portável. `pedalReader.ts` também depende de Canvas para ler quadros.
- Para integrar com o Foundable, mantenha as chamadas HTTPS no servidor. Substitua o ponto de controle `checkAccess` por autenticação e autorização por proprietário tanto na criação quanto na consulta. Substitua o mapa local e o callback `after` por metadados persistentes e uma fila durável. O worker deve ler a mídia de armazenamento privado por ID interno, com retenção definida, e alimentar o analisador com leituras verificadas de um decodificador e OCR compatíveis com o servidor. O protótipo deve rodar em loopback enquanto usar o controle local.


## Resultado dos testes de OCR

A suíte gera dois MP4s de três segundos com FFmpeg. O clipe de referência contém dígitos desenhados em posições e instantes conhecidos. Em 0 s, o servidor leu **108 km/h e marcha 3**. Em 1 s, leu **122 km/h e marcha 4**. As quatro leituras passaram pelo limiar de confiança de 70 usado no teste. O clipe sem HUD retornou campos nulos e estado `limited`. Um cabeçalho MP4 sem trilha também terminou com estado `limited`, sem evidências de pilotagem.

Os testes exercitam a decodificação e o OCR de pixels em arquivos MP4 de referência. A validação com gravações de corrida do ACC, estilos de HUD, compressão e layouts variados ainda está pendente.
