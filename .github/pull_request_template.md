<!-- Security vulnerability? Report it privately first: see SECURITY.md -->

## What and why

## Behavior changes

<!-- Anything existing users would notice: defaults, config, tools, ACLs, wire format. "None" is fine. -->

## Testing

- [ ] `npm run check`, `npm run lint`, and `npm test` pass
- [ ] New behavior has test coverage
- [ ] ACL changes are in both `acl.conf` and `dev-broker.js`, and `npm run test:mosquitto` passes
- [ ] No certificates, keys, logs, or personal hostnames are included
