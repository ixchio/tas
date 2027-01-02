/**
 * The app id (and for Google the secret) that a drive sign-in needs. They come from a
 * flag, the environment, or a question. Each is checked before anything else happens,
 * so a paste that slipped by one line (the id in the secret's place) shows up at once
 * and not after the password.
 */

export async function collectApp({ provider, options = {}, env = {}, interactive = false, askText, askHidden }) {
    let clientId = String(options.clientId || env.TAS_CLIENT_ID || '').trim();
    let clientSecret = String(options.clientSecret || env.TAS_CLIENT_SECRET || '').trim();
    const asking = interactive && !options.refreshToken;

    const checkId = value => {
        if (!value) return 'Required';
        if (/\s/.test(value)) return 'A client ID has no spaces in it';
        if (provider.clientIdPattern && !provider.clientIdPattern.test(value)) {
            return `That does not look like a ${provider.label} client ID. It ends with ${provider.clientIdEnds}`;
        }
        return true;
    };
    const checkSecret = value => {
        if (!value) return 'Required';
        if (/\s/.test(value)) return 'A secret has no spaces in it';
        if (provider.clientIdPattern?.test(value)) return 'That is the client ID. The secret is the other one, shown as "Client secret"';
        return true;
    };

    if (!clientId && asking) clientId = String(await askText(`${provider.label} client ID`, checkId)).trim();
    if (!clientId) throw new Error(`${provider.label} needs --client-id: the id of an app you register with ${provider.label} (steps: https://github.com/ixchio/tas/blob/main/docs/storage.md)`);
    const badId = checkId(clientId);
    if (badId !== true) throw new Error(badId);

    if (provider.needsSecret) {
        if (!clientSecret && asking) clientSecret = String(await askHidden(`${provider.label} client secret`, checkSecret)).trim();
        if (!clientSecret) throw new Error(`${provider.label} needs --client-secret as well`);
        const badSecret = checkSecret(clientSecret);
        if (badSecret !== true) throw new Error(badSecret);
    }
    return { clientId, clientSecret: clientSecret || undefined };
}
