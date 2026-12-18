import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ReconcileBalanceDto } from './dto/reconcile-balance.dto';
import { AccountsService } from './accounts.service';
import { CreateAccountDto } from './dto/create-account.dto';
import { UpdateAccountDto } from './dto/update-account.dto';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { FirebaseAuthGuard } from '../../common/guards/firebase-auth.guard';
import type { FirebaseUser } from '../../common/interfaces/firebase-user.interface';

@ApiTags('Accounts')
@ApiBearerAuth('firebase-auth')
@Controller('accounts')
@UseGuards(FirebaseAuthGuard)
export class AccountsController {
  constructor(private readonly accountsService: AccountsService) {}

  @Post()
  @ApiOperation({ summary: 'Crear una cuenta nueva' })
  @ApiResponse({ status: 201, description: 'Cuenta creada' })
  create(@CurrentUser() user: FirebaseUser, @Body() dto: CreateAccountDto) {
    return this.accountsService.create(user.uid, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Listar cuentas del usuario' })
  @ApiQuery({
    name: 'includeArchived',
    required: false,
    type: Boolean,
    description: 'Si true, incluye cuentas archivadas. Default false.',
  })
  findAll(
    @CurrentUser() user: FirebaseUser,
    @Query('includeArchived') includeArchived?: string,
  ) {
    return this.accountsService.findAll(user.uid, {
      includeArchived: includeArchived === 'true',
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Obtener detalle de una cuenta' })
  @ApiResponse({ status: 404, description: 'Cuenta no encontrada' })
  findOne(@CurrentUser() user: FirebaseUser, @Param('id') id: string) {
    return this.accountsService.findOne(user.uid, id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Actualizar cuenta' })
  @ApiResponse({ status: 409, description: 'No puedes archivar la default' })
  update(
    @CurrentUser() user: FirebaseUser,
    @Param('id') id: string,
    @Body() dto: UpdateAccountDto,
  ) {
    return this.accountsService.update(user.uid, id, dto);
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Eliminar cuenta (hard delete)',
    description:
      'Falla si tiene gastos asociados. Usa ?force=true para forzar (rompe integridad referencial).',
  })
  @ApiQuery({ name: 'force', required: false, type: Boolean })
  async remove(
    @CurrentUser() user: FirebaseUser,
    @Param('id') id: string,
    @Query('force') force?: string,
  ) {
    await this.accountsService.remove(user.uid, id, force === 'true');
    return { success: true };
  }

  @Get(':id/reconciliations')
  @ApiOperation({
    summary:
      'Consultar las conciliaciones de la cuenta, de la más reciente a la más antigua',
  })
  @ApiQuery({
    name: 'before',
    required: false,
    type: Number,
    description: 'Número de conciliación anterior al cual continuar',
  })
  reconciliations(
    @CurrentUser() user: FirebaseUser,
    @Param('id') id: string,
    @Query('before') before?: string,
  ) {
    return this.accountsService.listReconciliations(user.uid, id, before);
  }

  @Post(':id/reconcile')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Conciliar el saldo real de una cuenta',
    description:
      'Fija cuenta y efectivo sin crear movimientos ni cambiar la apertura.',
  })
  @ApiResponse({
    status: 409,
    description: 'Cuenta archivada, actualizada o con débitos en cola',
  })
  reconcile(
    @CurrentUser() user: FirebaseUser,
    @Param('id') id: string,
    @Body() dto: ReconcileBalanceDto,
  ) {
    return this.accountsService.reconcileBalance(user.uid, id, dto);
  }

  @Post(':id/recalculate')
  @ApiOperation({
    summary: 'Recalcular saldo de la cuenta',
    description:
      'Reconcilia saldos iniciales, gastos aplicados, transferencias, retiros, depósitos y abonos vigentes.',
  })
  recalculate(@CurrentUser() user: FirebaseUser, @Param('id') id: string) {
    return this.accountsService.recalculateBalance(user.uid, id);
  }
}
