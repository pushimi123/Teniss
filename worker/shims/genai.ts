// The Gemini SDK is not shipped to the Worker. The app only reaches this
// class when GEMINI_API_KEY is set, and the site does not set that key.

export class GoogleGenAI {
  constructor(_opts?: unknown) {
    throw new Error('Gemini web analysis is not available on the published site.');
  }
}

export default { GoogleGenAI };
