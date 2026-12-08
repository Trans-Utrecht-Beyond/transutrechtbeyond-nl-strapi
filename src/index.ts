import type { Core } from '@strapi/strapi';

const readActions = new Set(['findOne', 'findMany', 'findFirst', 'count']);

const apiTokenStrategy = 'content-api-token';

const publishedOnlyForPublicReads =
  (strapi: Core.Strapi): Parameters<Core.Strapi['documents']['use']>[0] =>
  async (context, next) => {
    const request = strapi.requestContext.get();
    const isContentApi = request?.state?.route?.info?.type === 'content-api';
    const viaApiToken = request?.state?.auth?.strategy?.name === apiTokenStrategy;
    if (isContentApi && !viaApiToken && readActions.has(context.action)) {
      context.params = { ...context.params, status: 'published' };
    }
    return next();
  };

export default {
  /**
   * An asynchronous register function that runs before
   * your application is initialized.
   *
   * This gives you an opportunity to extend code.
   */
  register({ strapi }: { strapi: Core.Strapi }) {
    strapi.documents.use(publishedOnlyForPublicReads(strapi));
  },

  /**
   * An asynchronous bootstrap function that runs before
   * your application gets started.
   *
   * This gives you an opportunity to set up your data model,
   * run jobs, or perform some special logic.
   */
  bootstrap(/*{ strapi }*/) {},
};
