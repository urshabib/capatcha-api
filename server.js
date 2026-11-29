// near your other lets:
let activeUA = UA;

// in getBaseHeaders():
'User-Agent': activeUA,

// in POST /admin/clearance, destructure and store:
const { clearance, proxyUrl, userAgent } = req.body || {};
// ...after setting clearanceCookie:
if (userAgent && typeof userAgent === 'string') activeUA = userAgent.trim();

// streams: cookie is IP-bound, so go through the proxy from the start:
pipeAudioStream(`${BASE_URL}/dl/${jobId}`, req, res, 3, Boolean(activeProxyUrl));
// and in GET /stream:
pipeAudioStream(result.downloadUrl, req, res, 3, Boolean(activeProxyUrl));