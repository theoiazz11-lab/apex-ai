# API local de análise de vídeo · v1

O protótipo usa Route Handlers do Next.js e vem desativado. Para testar, execute em `frontend/` com Node.js 24:

```sh
npm ci
npm test
APEX_VIDEO_API_ENABLED=1 npm run dev -- --hostname 127.0.0.1
```

Os testes sobem um servidor próprio. Encerre outro `next dev` deste checkout antes de executar a suíte.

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
| `completed` | No protótipo, análise concluída sobre a fixture. |
| `limited` | Upload passou pela inspeção do tamanho e da caixa inicial `ftyp`. Codec, trilha de vídeo e HUD seguem sem verificação. |
| `failed` | Processamento falhou. `result` é nulo e `error` descreve a falha. |

O objeto `result` tem `car` e `track` (strings ou nulos), `source`, `simulated`, `evidence`, `recommendations` e `limitations`. Na fixture, `source: "synthetic_hud"` e `simulated: true` identificam todas as evidências como sintéticas. Cada observação inclui tipo, intervalo em segundos, descrição e valor (variação em km/h ou diferença de marcha). No upload, `source: "uploaded_video"` e `simulated: false` identificam uma inspeção do cabeçalho real, com evidência `container_header`, formato `mp4` e tamanho em bytes. Use também `status` ao apresentar o resultado. Carro e pista ficam nulos nos dois modos. Recomendações e limitações são listas de texto. O resultado não estima uso dos pedais ou perda de tempo.

Erros dos métodos documentados retornam `{ "apiVersion": "v1", "error": { "code": "...", "message": "..." } }`.

| HTTP | Códigos |
| --- | --- |
| 400 | `empty_upload`, `invalid_mode`, `unexpected_body`, `upload_read_failed` |
| 404 | `job_not_found` (desconhecido ou expirado), `api_disabled` |
| 413 | `upload_too_large` |
| 415 | `unsupported_media_type` |
| 422 | `invalid_video` (cabeçalho incompatível ou truncado) |
| 429 | `job_capacity_reached` |

| Variável | Padrão | Valores aceitos |
| --- | --- | --- |
| `APEX_VIDEO_API_ENABLED` | Desativada | `1` ativa as rotas locais |
| `APEX_VIDEO_MAX_BYTES` | 20 MiB | Inteiro de 1 até 500 MiB em bytes |
| `APEX_VIDEO_MAX_JOBS` | 100 | Inteiro de 1 a 10.000 |
| `APEX_VIDEO_JOB_TTL_SECONDS` | 900 | Inteiro de 1 a 86.400 |

Valores numéricos inválidos usam o padrão. O limite de bytes é aplicado durante a leitura, mesmo sem `Content-Length`. Os bytes do vídeo são descartados; somente tamanho e cabeçalho são usados na validação. Os trabalhos ficam na memória de um único processo e expiram a partir da criação ou desaparecem no reinício.

## Reuso e integração futura

- `drivingAnalyzer.ts` recebe leituras tipadas e roda em Node.js sem carregar o leitor de HUD. O protótipo o exercita com a fixture para gerar observações de velocidade e marcha.
- `videoAnalyzer.ts` tem funções puras de intervalo e formatação, mas a leitura de metadados usa vídeo HTML. Sua validação de arquivo local atende ao navegador e tem uma política de formatos e tamanho diferente da API.
- `frameExtractor.ts` usa vídeo HTML e Canvas. `hudDetector.ts` contém regiões reutilizáveis e cálculo de coordenadas, mas o recorte usa Canvas. `hudReader.ts` prepara imagens com Canvas e cria um worker do Tesseract. A compatibilidade do pacote OCR com Node, por si só, não torna esse fluxo portável. `pedalReader.ts` também depende de Canvas para ler quadros.
- Para integrar com o Foundable, mantenha as chamadas HTTPS no servidor. Substitua o ponto de controle `checkAccess` por autenticação e autorização por proprietário tanto na criação quanto na consulta. Substitua o mapa local e o callback `after` por metadados persistentes e uma fila durável. O worker deve ler a mídia de armazenamento privado por ID interno, com retenção definida, e alimentar o analisador com leituras verificadas de um decodificador e OCR compatíveis com o servidor. O protótipo deve rodar em loopback enquanto usar o controle local.
