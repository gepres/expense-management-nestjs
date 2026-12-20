import {
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';
import { FirebaseAuthGuard } from '../../common/guards/firebase-auth.guard';
import { FirebaseService } from '../firebase/firebase.service';
import { CategoriesController } from './categories.controller';
import { CategoriesService } from './categories.service';
import { DEFAULT_CATEGORIES } from './constants/default-categories';

describe('PATCH /api/categories/:id', () => {
  let app: INestApplication;
  let server: Server;
  const path = '/api/categories/alimentacion';
  const template = DEFAULT_CATEGORIES.find((cat) => cat.id === 'alimentacion')!;
  const subcategorias = [
    { id: 'calle', nombre: 'Comida callejera', suggestions_ideas: ['PFC'] },
  ];
  let data: Record<string, unknown>;
  const update = jest.fn((patch: Record<string, unknown>) => {
    data = { ...data, ...patch };
  });
  const category = {
    get: () => ({ id: 'alimentacion', exists: true, data: () => data }),
    update,
  };
  const user = {
    collection: (name: string) => {
      expect(name).toBe('categories');
      return {
        doc: (id: string) => {
          expect(id).toBe('alimentacion');
          return category;
        },
      };
    },
  };
  const db = {
    collection: (name: string) => {
      expect(name).toBe('users');
      return {
        doc: (id: string) => {
          expect(id).toBe('u');
          return user;
        },
      };
    },
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [CategoriesController],
      providers: [
        CategoriesService,
        { provide: FirebaseService, useValue: { getFirestore: () => db } },
      ],
    })
      .overrideGuard(FirebaseAuthGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          ctx.switchToHttp().getRequest<{ user: { uid: string } }>().user = {
            uid: 'u',
          };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
    server = app.getHttpServer() as Server;
  });

  beforeEach(() => {
    update.mockClear();
    data = {
      ...template,
      userId: 'u',
      subcategorias: structuredClone(subcategorias),
    };
    delete data.id;
  });

  afterAll(async () => app.close());

  it('personaliza la copia predeterminada y conserva sus enlaces y sugerencias', async () => {
    const original = template.nombre;
    const fields = {
      nombre: 'Alimentos',
      icono: '🍛',
      color: '#205060',
      descripcion: 'Menú',
    };
    const res = await request(server).patch(path).send(fields);
    expect({
      status: res.status,
      message: (res.body as { message?: string }).message,
    }).toEqual({ status: 200 });
    expect(res.body).toMatchObject({
      ...fields,
      id: 'alimentacion',
      isDefault: true,
      userId: 'u',
      subcategorias,
    });
    expect(Object.keys(update.mock.calls[0][0]).sort()).toEqual(
      [...Object.keys(fields), 'updatedAt'].sort(),
    );
    expect(template.nombre).toBe(original);
    await request(server).delete(path).expect(400);
  });

  it.each([
    { id: 'otro' },
    { userId: 'otra' },
    { isDefault: false },
    { subcategorias: [] },
    { nombre: '  ' },
    { nombre: null },
  ])('rechaza cambios inválidos %p', async (payload) => {
    await request(server).patch(path).send(payload).expect(400);
    expect(update).not.toHaveBeenCalled();
  });

  it('rechaza otra titularidad', async () => {
    data.userId = 'otra';
    await request(server).patch(path).send({ nombre: 'Alimentos' }).expect(403);
    expect(update).not.toHaveBeenCalled();
  });

  it('permite un cambio parcial en una categoría personalizada', async () => {
    data.isDefault = false;
    await request(server).patch(path).send({ descripcion: '' }).expect(200);
    expect(data).toMatchObject({
      nombre: template.nombre,
      descripcion: '',
      subcategorias,
    });
  });

  it('la ruta de subcategoría admite vaciar las sugerencias', async () => {
    await request(server)
      .patch(path + '/subcategories/calle')
      .send({ suggestions_ideas: [] })
      .expect(200);
    expect(data.subcategorias).toEqual([
      { ...subcategorias[0], suggestions_ideas: [] },
    ]);
  });
});
