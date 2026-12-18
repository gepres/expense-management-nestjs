import { registerAs } from '@nestjs/config';
import { ratesFor, type UsageMeasure } from '@gastos/expense-ai';

// La API y el bot valoran cada llamada con la misma tabla de tarifas.
export default registerAs('aiPricing', () => ({
  rates: (p: UsageMeasure) => ratesFor(p, process.env),
}));
