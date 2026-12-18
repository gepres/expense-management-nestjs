import { Equals, IsISO8601, IsOptional, Matches } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

// Texto decimal en el límite HTTP para evitar que la conversión implícita
// de Nest convierta "" en 0. Las operaciones se hacen en céntimos.
const money = /^-?\d{1,12}(?:\.\d{1,2})?$/;
const message = 'Indica un saldo con un máximo de dos decimales.';

export class ReconcileBalanceDto {
  @ApiProperty({
    required: false,
    enum: ['cash'],
    description: 'Limita la conciliación al efectivo del bolsillo.',
  })
  @IsOptional()
  @Equals('cash')
  scope?: 'cash';

  @ApiProperty({ example: '0.00' })
  @Matches(money, { message })
  bankBalance: string;

  @ApiProperty({ example: '25.50' })
  @Matches(money, { message })
  cashBalance: string;

  @ApiProperty({ example: '450.00' })
  @Matches(money, { message })
  expectedBankBalance: string;

  @ApiProperty({ example: '25.50' })
  @Matches(money, { message })
  expectedCashBalance: string;

  @ApiProperty({ description: 'Versión de la cuenta al abrir la conciliación' })
  @IsISO8601({ strict: true })
  expectedUpdatedAt: string;
}
