// Apply small compatibility extensions to the existing API responses for the
// public seller-contact field. The upload route stores it on the authenticated user.
const registerPost = express.application.post;
express.application.post = function(route, ...handlers) {
  if (route === '/api/products' && handlers.length > 1) {
    const auth = handlers[0], rest = handlers.slice(1);
    handlers = [auth, async (req, res, next) => {
      try {
        const phone = String(req.body.contactPhone || '').trim();
        if (phone && /^[0-9+()\-\s]{6,30}$/.test(phone)) {
          await prisma.user.update({ where: { id: req.user.id }, data: { contactPhone: phone } });
        }
        next();
      } catch (error) { jsonError(res, error); }
    }, ...rest];
  }
  return registerPost.call(this, route, ...handlers);
};
const registerGet = express.application.get;
express.application.get = function(route, ...handlers) {
  if (route === '/api/auth/me' && handlers.length) {
    const original = handlers[0];
    handlers[0] = async (req, res, next) => {
      const send = res.json.bind(res);
      res.json = value => send(value && value.id ? { ...value, contactPhone: value.contactPhone || null, isSubscribed: value.isSubscribed || false, subscriptionEndDate: value.subscriptionEndDate || null } : value);
      return original(req, res, next);
    };
  }
  if (route === '/api/stores/:id' && handlers.length) {
    const original = handlers[0];
    handlers[0] = async (req, res, next) => {
      const send = res.json.bind(res);
      res.json = value => {
        if (!value) return send(value);
        prisma.user.findUnique({ where: { id: value.vendorId }, select: { contactPhone: true } })
          .then(vendor => send({ ...value, contactPhone: vendor?.contactPhone || null }))
          .catch(() => send(value));
      };
      return original(req, res, next);
    };
  }
  return registerGet.call(this, route, ...handlers);
};
