import { Injectable } from '@nestjs/common';

const TTL = 60 * 60 * 1000;
const ENDPOINT = 'https://api.frankfurter.dev/v2/rate';

@Injectable()
export class FxService {
  private readonly cache = new Map<
    string,
    { value: number; expires: number }
  >();
  private readonly inFlight = new Map<string, Promise<number>>();

  async getRate(from: string, to: string): Promise<number> {
    if (from === to) return 1;
    if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to))
      throw new Error('Par inválido');
    const pair = from + '/' + to;
    const cached = this.cache.get(pair);
    if (cached && cached.expires > Date.now()) return cached.value;
    const active = this.inFlight.get(pair);
    if (active) return active;
    const request = this.quote(from, to)
      .then((value) => {
        this.cache.set(pair, { value, expires: Date.now() + TTL });
        return value;
      })
      .finally(() => this.inFlight.delete(pair));
    this.inFlight.set(pair, request);
    return request;
  }

  private async quote(from: string, to: string): Promise<number> {
    const res = await fetch(ENDPOINT + '/' + from + '/' + to, {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    if (!res.ok) throw new Error('Frankfurter HTTP ' + res.status);
    const data = (await res.json()) as {
      base: string;
      quote: string;
      date: string;
      rate: number;
    };
    const age = Date.now() - Date.parse(data.date + 'T00:00:00Z');
    if (
      data.base !== from ||
      data.quote !== to ||
      !Number.isFinite(data.rate) ||
      data.rate <= 0 ||
      !Number.isFinite(age) ||
      age < -86400000 ||
      age > 7 * 86400000
    ) {
      throw new Error('Cotización inválida o desactualizada');
    }
    return data.rate;
  }
}
