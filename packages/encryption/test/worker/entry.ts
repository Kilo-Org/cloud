export default {
  async fetch(): Promise<Response> {
    return new Response('encryption worker test fixture');
  },
};
