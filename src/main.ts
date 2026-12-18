// src/main.ts
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import * as bodyParser from 'body-parser';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn', 'log', 'debug', 'verbose'],
  });

  const configService = app.get(ConfigService);

  // Global prefix
  app.setGlobalPrefix('api');

  // IMPORTANTE: Body parser para Twilio (debe ir ANTES de CORS y otros middlewares)
  app.use(bodyParser.urlencoded({ extended: true }));
  app.use(bodyParser.json());

  // CORS Configuration
  const corsOrigin = configService.get<string>('CORS_ORIGIN');
  app.enableCors({
    origin: corsOrigin && corsOrigin.split(','),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
  });

  // Global validation pipe
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    }),
  );

  // Global filters
  app.useGlobalFilters(new HttpExceptionFilter());

  // Global interceptors
  app.useGlobalInterceptors(new LoggingInterceptor());

  // Swagger documentation
  const config = new DocumentBuilder()
    .setTitle('Gastos Backend API')
    .setDescription(
      'API REST para asistente IA de gestión de gastos personales',
    )
    .setVersion('1.0')
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description: 'Firebase ID Token',
      },
      'firebase-auth',
    )
    .addTag('Users', 'Autenticación y perfil de usuario')
    .addTag('Categories', 'Categorías de gastos')
    .addTag('Chat', 'Conversaciones con el asistente IA')
    .addTag('Receipts', 'Escaneo y procesamiento de comprobantes')
    .addTag('Expenses', 'Gestión de gastos')
    .addTag(
      'Import',
      'Importación masiva de gastos desde Excel o JSON con validación y análisis IA',
    )
    .addTag('Payment Methods', 'Gestión de métodos de pago')
    .addTag('Currencies', 'Gestión de monedas')
    .addTag('Health', 'Gestión de salud del API')
    .addTag('Shortcuts', 'Gestión de atajos')
    .addTag('Shared Groups', 'Gestión de grupos compartidos')
    .addTag('Voice', 'Gestión de voz')
    .addTag('Whatsapp', 'Gestión de WhatsApp')
    .build();

  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, document, {
    swaggerOptions: {
      persistAuthorization: true,
      docExpansion: 'none',
      filter: true,
      showRequestDuration: true,
    },
    customSiteTitle: 'Gastos Backend API - Documentation',
    customCssUrl: 'https://unpkg.com/swagger-ui-dist@5.11.0/swagger-ui.css',
    customJs: [
      'https://unpkg.com/swagger-ui-dist@5.11.0/swagger-ui-bundle.js',
      'https://unpkg.com/swagger-ui-dist@5.11.0/swagger-ui-standalone-preset.js',
    ],
  });

  const port = configService.get<number>('PORT') || 3000;
  // Los tokens del emulador de Auth son solo para pruebas en este equipo.
  const host = process.env.FIREBASE_AUTH_EMULATOR_HOST ? '127.0.0.1' : '0.0.0.0';
  await app.listen(port, host);

  const environment = configService.get<string>('NODE_ENV') || 'development';
  logger.log(`🚀 Application is running on: http://localhost:${port}`);
  logger.log(`📚 Swagger documentation: http://localhost:${port}/api/docs`);
  logger.log(`🌍 Environment: ${environment}`);
  logger.log(`🔓 CORS enabled for: ${corsOrigin || '*'}`);
  logger.log(`📱 WhatsApp webhook ready at: /api/whatsapp/webhook`);
}
void bootstrap();
