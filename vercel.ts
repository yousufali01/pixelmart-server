import { routes, deploymentEnv, type VercelConfig } from '@vercel/config/v1';
 
export const config: VercelConfig = {
  buildCommand: 'npm run build',
  framework: 'nextjs',
 
  rewrites: [
    routes.rewrite('/api/(.*)', 'https://backend.api.example.com/$1'),
    routes.rewrite('/(.*)', 'https://api.example.com/$1', {
      requestHeaders: {
        authorization: `Bearer ${deploymentEnv('API_TOKEN')}`,
      },
    }),
    routes.rewrite(
      '/users/:userId/posts/:postId',
      'https://api.example.com/users/$1/posts/$2',
      ({ userId, postId }) => ({
        requestHeaders: {
          'x-user-id': userId,
          'x-post-id': postId,
          authorization: `Bearer ${deploymentEnv('API_KEY')}`,
        },
      }),
    ),
  ],
 
  redirects: [routes.redirect('/old-docs', '/docs', { permanent: true })],
 
  headers: [
    routes.cacheControl('/static/(.*)', {
      public: true,
      maxAge: '1 week',
      immutable: true,
    }),
  ],
 
  crons: [{ path: '/api/cleanup', schedule: '0 0 * * *' }],
};